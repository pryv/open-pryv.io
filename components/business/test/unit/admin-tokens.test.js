/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [ADTK] script tokens (business/src/admin/tokens.ts): the row holds the
 * hash only; a token reads as refused once expired, revoked, past this core's
 * lifetime cap or when its holder holds no grant; a malformed row, another
 * version or an unknown value reads as none; lookup by id prefix and its
 * ambiguity; the revocation is a compare-and-set and idempotent; the sweep
 * keeps rows ended less than 30 days ago; the live-token ceiling; the
 * allow-list of the permissions a token may carry, disjoint from every
 * step-up, owner-only and platform-only permission; the configuration keys.
 * Over an in-memory store with the platform store's semantics (the engines
 * are covered by the api-server suite [SATK]).
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as tokens from '../../src/admin/tokens.ts';
import { grantRole, revokeRole, revokeSessionsOf, ROLE_PERMISSIONS } from '../../src/admin/roles.ts';
import { TOKEN_PERMISSIONS, STEP_UP_PERMISSIONS, OWNER_ONLY_PERMISSIONS, PLATFORM_ONLY_WRITES, PERMISSIONS } from '../../src/admin/permissions.ts';
import { describeAdminConfig } from '../../src/admin/config.ts';
import { KEYS } from '../../src/admin/store.ts';
import { keyDef, coreKeyDef } from '../../src/platformConfig/index.ts';

const DAY = 24 * 3600 * 1000;
const CORE = { coreId: 'adtk-core', hosting: null, zone: null, region: null, regions: [], hierarchy: false };
const CTX = { core: CORE, policy: null, maxTtlMs: 90 * DAY };

function memoryStore () {
  const kv = new Map();
  return {
    kv,
    async getPlatformKv (key) { return kv.get(key) ?? null; },
    async setPlatformKv (key, value) { kv.set(key, value); },
    async setPlatformKvIfAbsent (key, value) { if (kv.has(key)) return false; kv.set(key, value); return true; },
    async replacePlatformKvIfValue (key, expected, next) {
      if (kv.get(key) !== expected) return false;
      if (next == null) kv.delete(key); else kv.set(key, next);
      return true;
    },
    async deletePlatformKv (key) { kv.delete(key); },
    async listPlatformKvEntries (prefix) { return [...kv].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  };
}

async function withHolder (db, holder, role = 'owner', scope = 'platform', now = Date.now() - 1000) {
  await grantRole(db, holder, { role, scope, grantedBy: 'test', via: 'grant', now });
}

function mintOpts (over = {}) {
  const now = Date.now();
  return { name: 'adtk job', holder: 'adtk-holder', permissions: ['users:read'], now, expiresAt: now + 30 * DAY, createdBy: 'adtk-owner', createdOn: 'adtk-core', ...over };
}

describe('[ADTK] script tokens', function () {
  it('[ADTK1] a mint writes the row under the hash only; the token reads back with its permissions on this core', async () => {
    const db = memoryStore();
    await withHolder(db, 'adtk-holder');
    const { token, view } = await tokens.mintToken(db, mintOpts());
    assert.match(token, /^pryv-adm-[A-Za-z0-9_-]{43}$/);
    const hash = createHash('sha256').update(token).digest('hex');
    const keys = [...db.kv.keys()].filter((k) => k.startsWith(KEYS.adminTokenPrefix));
    assert.deepEqual(keys, [KEYS.adminTokenPrefix + hash]);
    assert.equal(view.id, hash.slice(0, 16));
    for (const value of db.kv.values()) assert.ok(!value.includes(token) && !value.includes(token.slice(9)), 'no row holds the secret');
    const r = await tokens.resolveScriptToken(db, token, Date.now(), CTX);
    assert.equal(r.ok, true);
    assert.deepEqual([...r.token.permissions], ['users:read']);
    assert.equal(r.token.holder, 'adtk-holder');
    assert.equal(r.token.id, view.id);
  });

  it('[ADTK2] expired, revoked, over this core\'s cap, holder without grant or with its sessions revoked: refused with the reason; unknown value, malformed row, other version: none', async () => {
    const db = memoryStore();
    await withHolder(db, 'adtk-holder');
    const now = Date.now();
    const { token, view } = await tokens.mintToken(db, mintOpts({ now, expiresAt: now + 60 * DAY }));
    assert.equal((await tokens.resolveScriptToken(db, token, now + 61 * DAY, CTX)).reason, 'expired');
    assert.equal((await tokens.resolveScriptToken(db, token, now, { ...CTX, maxTtlMs: 30 * DAY })).reason, 'ttl-cap');
    await revokeSessionsOf(db, 'adtk-holder', now + 1);
    assert.equal((await tokens.resolveScriptToken(db, token, now + 2, CTX)).reason, 'holder', 'sessions revoke ends it');
    // A new grant does not bring it back (the row keeps sessionsRevokedAt).
    await revokeRole(db, 'adtk-holder', { now: now + 3, force: true });
    await withHolder(db, 'adtk-holder', 'owner', 'platform', now + 4);
    assert.equal((await tokens.resolveScriptToken(db, token, now + 5, CTX)).reason, 'holder', 're-granted: stays dead');
    const second = await tokens.mintToken(db, mintOpts({ now: now + 10, expiresAt: now + 10 + DAY }));
    assert.equal((await tokens.resolveScriptToken(db, second.token, now + 11, CTX)).ok, true);
    await revokeRole(db, 'adtk-holder', { now: now + 12, force: true });
    assert.equal((await tokens.resolveScriptToken(db, second.token, now + 13, CTX)).reason, 'holder', 'role row deleted');
    await withHolder(db, 'adtk-holder', 'owner', 'platform', now + 14);
    const third = await tokens.mintToken(db, mintOpts({ now: now + 20, expiresAt: now + 20 + DAY }));
    assert.equal((await tokens.resolveScriptToken(db, third.token, now + 20, CTX)).ok, true);
    await tokens.revokeToken(db, third.view.id, { now: now + 21, by: 'adtk-owner' });
    assert.equal((await tokens.resolveScriptToken(db, third.token, now + 22, CTX)).reason, 'revoked');

    assert.equal(await tokens.resolveScriptToken(db, 'pryv-adm-' + 'A'.repeat(43), now, CTX), null, 'unknown value');
    assert.equal(await tokens.resolveScriptToken(db, 'not-a-token', now, CTX), null, 'not of the shape');
    assert.equal(await tokens.resolveScriptToken(db, token.slice(9), now, CTX), null, 'without its prefix');
    const key = KEYS.adminTokenPrefix + createHash('sha256').update(token).digest('hex');
    db.kv.set(key, '{not json');
    assert.equal(await tokens.resolveScriptToken(db, token, now, CTX), null, 'malformed');
    db.kv.set(key, JSON.stringify({ ...JSON.parse(db.kv.get(KEYS.adminTokenPrefix + createHash('sha256').update(second.token).digest('hex'))), v: 2 }));
    assert.equal(await tokens.resolveScriptToken(db, token, now, CTX), null, 'another version');
    assert.equal(view.id.length, 16);
  });

  it('[ADTK3] the permissions at use: listed, in the allow-list, and given on this core by the holder\'s grants and local policy', async () => {
    const db = memoryStore();
    await withHolder(db, 'adtk-aud', 'auditor', 'core:adtk-core');
    const now = Date.now();
    const { token } = await tokens.mintToken(db, mintOpts({ holder: 'adtk-aud', permissions: ['users:read', 'managedStorage:read'] }));
    const here = await tokens.resolveScriptToken(db, token, now, CTX);
    assert.deepEqual([...here.token.permissions], ['users:read'], 'an auditor holds no managedStorage:read');
    const elsewhere = await tokens.resolveScriptToken(db, token, now, { ...CTX, core: { ...CORE, coreId: 'adtk-other' } });
    assert.equal(elsewhere.ok, true);
    assert.deepEqual([...elsewhere.token.permissions], [], 'a grant of another core gives nothing here');
    const policy = { acceptReplicatedGrants: false, requireLocalScope: new Set(), localGrants: [] };
    assert.deepEqual([...(await tokens.resolveScriptToken(db, token, now, { ...CTX, policy })).token.permissions], [], 'replicated grants refused');
    const local = { ...policy, localGrants: [{ userId: 'adtk-aud', role: 'owner' }] };
    assert.deepEqual([...(await tokens.resolveScriptToken(db, token, now, { ...CTX, policy: local })).token.permissions].sort(), ['managedStorage:read', 'users:read'], 'a local grant');
    const required = { acceptReplicatedGrants: true, requireLocalScope: new Set(['users:read']), localGrants: [] };
    assert.deepEqual([...(await tokens.resolveScriptToken(db, token, now, { ...CTX, policy: required })).token.permissions], [], 'requireLocalScope');
    // A row naming a permission outside the allow-list (written by hand) gives nothing of it, even to a holder of it.
    await withHolder(db, 'adtk-aud', 'owner', 'platform');
    const key = [...db.kv.keys()].find((k) => k.startsWith(KEYS.adminTokenPrefix));
    db.kv.set(key, JSON.stringify({ ...JSON.parse(db.kv.get(key)), permissions: ['users:read', 'roles:grant', 'users:delete'] }));
    assert.deepEqual([...(await tokens.resolveScriptToken(db, token, now, CTX)).token.permissions], ['users:read']);
  });

  it('[ADTK4] revoke by id: compare-and-set, idempotent, the row kept; an unknown or malformed id; an ambiguous prefix', async () => {
    const db = memoryStore();
    await withHolder(db, 'adtk-holder');
    const { view } = await tokens.mintToken(db, mintOpts());
    const now = Date.now();
    const first = await tokens.revokeToken(db, view.id, { now, by: 'adtk-owner' });
    assert.equal(first.outcome, 'revoked');
    assert.equal(first.view.revokedAt, now);
    assert.equal(first.view.revokedBy, 'adtk-owner');
    const again = await tokens.revokeToken(db, view.id, { now: now + 5, by: 'admin-key' });
    assert.equal(again.outcome, 'already-revoked');
    assert.equal(again.view.revokedAt, now, 'the first revocation stands');
    assert.equal(again.view.revokedBy, 'adtk-owner');
    assert.equal((await tokens.listTokens(db, now + 10)).length, 1, 'the row is kept');
    assert.deepEqual(await tokens.revokeToken(db, '0'.repeat(16), { now, by: 'x' }), { outcome: 'unknown' });
    assert.deepEqual(await tokens.revokeToken(db, 'not-hex', { now, by: 'x' }), { outcome: 'unknown' });
    assert.deepEqual(await tokens.revokeToken(db, view.id.slice(0, 8), { now, by: 'x' }), { outcome: 'unknown' }, 'shorter than an id');
    // Two rows sharing the 16 first characters (forged: 2^-64 otherwise).
    const row = db.kv.get([...db.kv.keys()].find((k) => k.startsWith(KEYS.adminTokenPrefix)));
    db.kv.set(KEYS.adminTokenPrefix + 'ab'.repeat(8) + '1'.repeat(48), row);
    db.kv.set(KEYS.adminTokenPrefix + 'ab'.repeat(8) + '2'.repeat(48), row);
    assert.deepEqual(await tokens.revokeToken(db, 'ab'.repeat(8), { now, by: 'x' }), { outcome: 'ambiguous', count: 2 });
    assert.equal((await tokens.revokeToken(db, 'ab'.repeat(8) + '1', { now, by: 'x' })).outcome, 'already-revoked', 'a longer prefix');
    // The compare-and-set never writes over a row changed meanwhile.
    const other = await tokens.mintToken(db, mintOpts({ name: 'adtk other' }));
    const otherKey = [...db.kv.keys()].find((k) => k.startsWith(KEYS.adminTokenPrefix + other.view.id));
    const replace = db.replacePlatformKvIfValue;
    let raced = false;
    db.replacePlatformKvIfValue = async (key, expected, next) => {
      if (!raced && key === otherKey) {
        raced = true;
        db.kv.set(key, JSON.stringify({ ...JSON.parse(expected), revokedAt: now - 1, revokedBy: 'racer' }));
      }
      return replace(key, expected, next);
    };
    const racedOut = await tokens.revokeToken(db, other.view.id, { now, by: 'adtk-owner' });
    assert.equal(racedOut.outcome, 'already-revoked');
    assert.equal(racedOut.view.revokedBy, 'racer');
  });

  it('[ADTK5] list: states on this core; the sweep deletes rows ended over 30 days ago, keeps the younger ones', async () => {
    const db = memoryStore();
    await withHolder(db, 'adtk-holder');
    await withHolder(db, 'adtk-nobody');
    const now = Date.now();
    const active = await tokens.mintToken(db, mintOpts({ name: 'active' }));
    const expired = await tokens.mintToken(db, mintOpts({ name: 'expired', now: now - 40 * DAY, expiresAt: now - 20 * DAY }));
    const old = await tokens.mintToken(db, mintOpts({ name: 'old', now: now - 80 * DAY, expiresAt: now - 31 * DAY }));
    const revoked = await tokens.mintToken(db, mintOpts({ name: 'revoked' }));
    await tokens.revokeToken(db, revoked.view.id, { now, by: 'adtk-owner' });
    const orphan = await tokens.mintToken(db, mintOpts({ name: 'orphan', holder: 'adtk-nobody' }));
    await revokeRole(db, 'adtk-nobody', { now, force: true });
    const listed = await tokens.listTokens(db, now + 1);
    const byName = Object.fromEntries(listed.map((t) => [t.name, t.state]));
    assert.deepEqual(byName, { expired: 'expired', active: 'active', revoked: 'revoked', orphan: 'holder-without-role' });
    assert.ok(!listed.some((t) => t.id === old.view.id), 'swept by the next mint');
    const tokenRows = () => [...db.kv.keys()].filter((k) => k.startsWith(KEYS.adminTokenPrefix));
    assert.equal(tokenRows().length, 4, 'the old row deleted');
    for (const t of listed) assert.deepEqual(Object.keys(t).sort(), ['createdAt', 'createdBy', 'createdOn', 'expiresAt', 'holder', 'id', 'name', 'permissions', 'revokedAt', 'revokedBy', 'state']);
    assert.ok(active.view.id && expired.view.id && orphan.view.id);
    // A read never deletes: a row ended long ago (written by hand) stays and is listed, until a revocation sweeps.
    const ancient = { v: 1, name: 'ancient', holder: 'adtk-holder', permissions: ['users:read'], createdAt: now - 90 * DAY, expiresAt: now - 60 * DAY, createdBy: 'adtk-owner', createdOn: 'adtk-core' };
    db.kv.set(KEYS.adminTokenPrefix + 'f'.repeat(64), JSON.stringify(ancient));
    const again = await tokens.listTokens(db, now + 2);
    assert.equal(tokenRows().length, 5, 'the list deleted nothing');
    assert.equal(again.find((t) => t.name === 'ancient').state, 'expired');
    await tokens.revokeToken(db, active.view.id, { now: now + 3, by: 'adtk-owner' });
    assert.equal(tokenRows().length, 4, 'the revocation swept it');
  });

  it('[ADTK9] sessions revoke with the clock tolerance: a token minted on a core 90 s ahead is refused, one minted after the tolerance is not; a new row\'s stamp has no tolerance', async () => {
    const db = memoryStore();
    const t0 = Date.now();
    await withHolder(db, 'adtk-holder', 'owner', 'platform', t0 - 10 * 60 * 1000);
    // Minted on a core whose clock is 90 s ahead, then `sessions revoke` on a core at the right time.
    const ahead = await tokens.mintToken(db, mintOpts({ now: t0 + 90 * 1000, expiresAt: t0 + DAY }));
    const within = await tokens.mintToken(db, mintOpts({ name: 'adtk within', now: t0 + 50 * 1000, expiresAt: t0 + DAY }));
    await revokeSessionsOf(db, 'adtk-holder', t0 + 40 * 1000);
    const at = t0 + 120 * 1000;
    assert.equal((await tokens.resolveScriptToken(db, ahead.token, at, CTX)).reason, 'holder', '90 s ahead: still refused (within 40 s + 60 s)');
    assert.equal((await tokens.resolveScriptToken(db, within.token, at, CTX)).reason, 'holder');
    const after = await tokens.mintToken(db, mintOpts({ name: 'adtk after', now: t0 + 101 * 1000, expiresAt: t0 + DAY }));
    assert.equal((await tokens.resolveScriptToken(db, after.token, at, CTX)).ok, true, 'minted past the tolerance');
    const { readRoleRow } = await import('../../src/admin/roles.ts');
    const role = await readRoleRow(db, 'adtk-holder');
    assert.equal(role.tokensRevokedAt, t0 + 40 * 1000);
    assert.equal(tokens.holderRecentlyRevoked(role, t0 + 99 * 1000), true);
    assert.equal(tokens.holderRecentlyRevoked(role, t0 + 101 * 1000), false);
    // A new row (a role given to an account that held none) stamps sessionsRevokedAt only: a token minted at once works.
    await withHolder(db, 'adtk-new', 'auditor', 'platform', t0);
    const fresh = await tokens.mintToken(db, mintOpts({ name: 'adtk fresh', holder: 'adtk-new', now: t0 + 1, expiresAt: t0 + DAY }));
    assert.equal((await tokens.resolveScriptToken(db, fresh.token, t0 + 2, CTX)).ok, true);
    assert.equal(tokens.holderRecentlyRevoked(await readRoleRow(db, 'adtk-new'), t0 + 2), false);
  });

  it('[ADTK10] the list says, per core, whether this core takes each token now and why not', async () => {
    const db = memoryStore();
    await withHolder(db, 'adtk-owner-h', 'owner', 'platform');
    await withHolder(db, 'adtk-aud', 'auditor', 'core:adtk-other');
    const now = Date.now();
    const ok = await tokens.mintToken(db, mintOpts({ name: 'ok', holder: 'adtk-owner-h', permissions: ['users:read', 'managedStorage:read'] }));
    await tokens.mintToken(db, mintOpts({ name: 'long', holder: 'adtk-owner-h', expiresAt: now + 60 * DAY }));
    await tokens.mintToken(db, mintOpts({ name: 'elsewhere', holder: 'adtk-aud' }));
    const gone = await tokens.mintToken(db, mintOpts({ name: 'gone', holder: 'adtk-owner-h' }));
    await tokens.revokeToken(db, gone.view.id, { now, by: 'adtk-owner' });
    const here = { ...CTX, accept: true, maxTtlMs: 45 * DAY };
    const byName = async (ctx) => Object.fromEntries((await tokens.listTokens(db, now + 1, ctx)).map((t) => [t.name, [t.state, t.here]]));
    assert.deepEqual(await byName(here), {
      ok: ['active', { usable: true, reason: null, permissions: ['users:read', 'managedStorage:read'] }],
      long: ['active', { usable: false, reason: 'ttl-cap', permissions: [] }],
      elsewhere: ['active', { usable: false, reason: 'no-permission', permissions: [] }],
      gone: ['revoked', { usable: false, reason: 'revoked', permissions: [] }]
    });
    const off = await byName({ ...here, accept: false });
    for (const [name, [, h]] of Object.entries(off)) assert.deepEqual(h, { usable: false, reason: 'core-policy', permissions: [] }, name);
    assert.equal((await tokens.listTokens(db, now + 1)).find((t) => t.id === ok.view.id).here, undefined, 'without a core context: no here');
  });

  it('[ADTK6] the mint refuses a name, a permission outside the allow-list, a past expiry; past MAX_LIVE_TOKENS live tokens, TokenLimitError', async () => {
    const db = memoryStore();
    await withHolder(db, 'adtk-holder');
    await assert.rejects(tokens.mintToken(db, mintOpts({ name: 'bad/name' })), /invalid name/);
    await assert.rejects(tokens.mintToken(db, mintOpts({ permissions: ['users:write'] })), /allow-list/);
    await assert.rejects(tokens.mintToken(db, mintOpts({ permissions: [] })), /allow-list/);
    await assert.rejects(tokens.mintToken(db, mintOpts({ expiresAt: Date.now() - 1 })), /future/);
    for (let i = 0; i < tokens.MAX_LIVE_TOKENS; i++) await tokens.mintToken(db, mintOpts({ name: 'adtk ' + i }));
    await assert.rejects(tokens.mintToken(db, mintOpts()), (err) => err instanceof tokens.TokenLimitError && err.id === 'token-limit-reached');
    const one = (await tokens.listTokens(db, Date.now()))[0];
    await tokens.revokeToken(db, one.id, { now: Date.now(), by: 'adtk-owner' });
    await tokens.mintToken(db, mintOpts({ name: 'adtk room again' }));
  });

  it('[ADTK7] the allow-list: reads only, no step-up, owner-only nor platform-only permission, no credential-minting name; adminTokens:* where the contract puts them', () => {
    assert.deepEqual([...TOKEN_PERMISSIONS], ['users:read', 'managedStorage:read']);
    for (const p of TOKEN_PERMISSIONS) {
      assert.ok(PERMISSIONS.includes(p), p);
      assert.ok(p.endsWith(':read'), p);
      assert.ok(!STEP_UP_PERMISSIONS.has(p), p + ' step-up');
      assert.ok(!OWNER_ONLY_PERMISSIONS.has(p), p + ' owner-only');
      assert.ok(!PLATFORM_ONLY_WRITES.has(p), p + ' platform-only');
      assert.ok(!p.startsWith('adminTokens:') && !p.startsWith('roles:') && p !== 'claimCodes:mint' && p !== 'bootstrap:issue', p);
    }
    for (const set of [STEP_UP_PERMISSIONS, OWNER_ONLY_PERMISSIONS, PLATFORM_ONLY_WRITES]) assert.ok(set.has('adminTokens:write'));
    assert.ok(!STEP_UP_PERMISSIONS.has('adminTokens:read'));
    for (const role of ['owner', 'operator', 'auditor']) assert.ok(ROLE_PERMISSIONS[role].includes('adminTokens:read'), role);
    for (const role of ['support', 'app-reviewer', 'viewer']) assert.ok(!ROLE_PERMISSIONS[role].includes('adminTokens:read'), role);
    for (const role of ['operator', 'support', 'auditor', 'app-reviewer', 'viewer']) assert.ok(!ROLE_PERMISSIONS[role].includes('adminTokens:write'), role);
  });

  it('[ADTK8] admin.scriptTokens.*: accept false and 90 days by default; types and bounds refused; never a key of the platform store', () => {
    const cfg = (values) => ({ get: (k) => values[k] });
    const d = describeAdminConfig(cfg({}));
    assert.deepEqual(d.problems, []);
    assert.deepEqual(d.value.scriptTokens, { accept: false, maxTtlDays: 90, maxTtlMs: 90 * DAY });
    const on = describeAdminConfig(cfg({ 'admin:scriptTokens:accept': true, 'admin:scriptTokens:maxTtlDays': 366 }));
    assert.deepEqual(on.problems, []);
    assert.equal(on.value.scriptTokens.accept, true);
    assert.equal(on.value.scriptTokens.maxTtlDays, 366);
    for (const [k, v] of [['accept', 'yes'], ['accept', 1], ['maxTtlDays', 0], ['maxTtlDays', 367], ['maxTtlDays', 1.5], ['maxTtlDays', 'ten']]) {
      const r = describeAdminConfig(cfg({ ['admin:scriptTokens:' + k]: v }));
      assert.equal(r.problems.length, 1, k + '=' + JSON.stringify(v));
      assert.match(r.problems[0].message, new RegExp('admin.scriptTokens.' + k));
      assert.equal(r.value.scriptTokens.accept, false, 'an invalid value reads as the default');
    }
    // Each core's own files decide: the platform store holds no such key, platform-wide nor per core.
    for (const key of ['admin.scriptTokens.accept', 'admin.scriptTokens.maxTtlDays', 'admin.scriptTokens']) {
      assert.equal(keyDef(key), null, key);
      assert.equal(coreKeyDef(key), null, key);
    }
  });
});
