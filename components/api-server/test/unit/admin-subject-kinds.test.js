/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');

/**
 * [ASBK] the kinds of administration subject read fail closed: only the admin
 * key and the setup session hold the key's powers. An administrator session
 * is judged by its grants; a kind the helpers do not know (a later kind, a
 * script token) holds no platform-wide permission, always lacks the second
 * factor, is never recorded as the admin key, and is never cleared of a
 * review conflict.
 */

describe('[ASBK] administration subject kinds, fail closed', function () {
  const { isKeyLike, holdsPlatformPermission, isStepUpMissing } = require('api-server/src/methods/helpers/ownerGate.ts');
  const { updatedByOf } = require('api-server/src/methods/helpers/platformConfigShared.ts');
  const { actorOf } = require('api-server/src/methods/helpers/adminAudit.ts');
  const { reviewConflictOf } = require('api-server/src/methods/helpers/reviewConflict.ts');
  const { PERMISSIONS } = require('business/src/admin/permissions.ts');

  const config = { get: (k) => (k === 'core:id' ? 'asbk-core' : undefined) };
  const all = () => new Set(PERMISSIONS);
  const now = Date.now();
  const role = (scope) => ({ grants: [{ role: 'owner', scope, grantedAt: now - 1000, grantedBy: 'test', via: 'grant' }], updatedAt: now - 1000 });
  const session = (scope, mfaAt) => ({
    kind: 'session',
    userId: 'asbk-user',
    permissions: all(),
    denied: [],
    role: role(scope),
    session: { userId: 'asbk-user', homeCore: 'asbk-core', mfaAt, createdAt: now - 1000, expiresAt: now + 60000 }
  });
  // Kinds these helpers do not know, holding every permission: none of it may count.
  const unknownKinds = [
    { kind: 'token', userId: 'asbk-holder', permissions: all(), denied: [] },
    { kind: 'some-later-kind', permissions: all(), denied: [] }
  ];

  it('[ASBK1] isKeyLike: the admin key and the setup session only', () => {
    assert.strictEqual(isKeyLike({ kind: 'key', permissions: all(), denied: [] }), true);
    assert.strictEqual(isKeyLike({ kind: 'setup', permissions: all(), denied: [] }), true);
    for (const s of [undefined, session('platform', now), { kind: 'peer', permissions: all(), denied: [] }, ...unknownKinds]) {
      assert.strictEqual(isKeyLike(s), false, JSON.stringify(s?.kind));
    }
  });

  it('[ASBK2] holdsPlatformPermission: the key, the setup session, a platform owner; never a core-scoped owner nor an unknown kind', () => {
    assert.strictEqual(holdsPlatformPermission({ kind: 'key', permissions: all(), denied: [] }, 'config:security'), true);
    assert.strictEqual(holdsPlatformPermission({ kind: 'setup', permissions: all(), denied: [] }, 'config:security'), true);
    assert.strictEqual(holdsPlatformPermission(session('platform', now), 'config:security'), true);
    assert.strictEqual(holdsPlatformPermission(session('core:asbk-core', now), 'config:security'), false);
    for (const s of unknownKinds) assert.strictEqual(holdsPlatformPermission(s, 'config:security'), false, s.kind);
  });

  it('[ASBK3] isStepUpMissing: never for the key, the setup session or a peer call; always for an unknown kind; by age for a session', () => {
    for (const kind of ['key', 'setup', 'peer']) assert.strictEqual(isStepUpMissing({ kind, permissions: all(), denied: [] }, config), false, kind);
    // The factor's time is taken here (the suite may have been loaded minutes earlier).
    assert.strictEqual(isStepUpMissing(session('platform', Date.now()), config), false, 'a recent factor');
    assert.strictEqual(isStepUpMissing(session('platform', Date.now() - 3600 * 1000), config), true, 'an old factor');
    for (const s of unknownKinds) assert.strictEqual(isStepUpMissing(s, config), true, s.kind);
  });

  it('[ASBK4] updatedByOf and actorOf: a write by an unknown kind is refused, never recorded as the admin key', () => {
    assert.deepStrictEqual(updatedByOf(config, { kind: 'key', permissions: all(), denied: [] }), { kind: 'admin-key', coreId: 'asbk-core' });
    assert.deepStrictEqual(updatedByOf(config, { kind: 'setup', permissions: all(), denied: [] }), { kind: 'setup', coreId: 'asbk-core' });
    assert.deepStrictEqual(updatedByOf(config, session('platform', now)), { kind: 'session', userId: 'asbk-user', coreId: 'asbk-core' });
    assert.strictEqual(actorOf({ kind: 'key', permissions: all(), denied: [] }), 'admin-key');
    assert.strictEqual(actorOf(session('platform', now)), 'asbk-user');
    for (const s of unknownKinds) {
      assert.throws(() => updatedByOf(config, s), /no writer/, s.kind);
      assert.throws(() => actorOf(s), /no actor/, s.kind);
    }
  });

  it('[ASBK5] reviewConflictOf: an unknown kind is never cleared', async () => {
    const lookups = { usernameOf: async () => null, userIdOf: async () => null, delegatesOf: async () => [], membersOf: async () => [] };
    for (const s of unknownKinds) {
      assert.deepStrictEqual(await reviewConflictOf(s, 'owner', lookups), { verdict: 'conflict', reason: 'delegation-unverified' }, s.kind);
    }
  });

  it('[ASBK6] the inline readings: this core\'s accounts only, no redirect, the lockout guards and the second factor, for an unknown kind as for a session', () => {
    const { isLimitedToThisCore, mayBeRedirected, guardsPortalLockout, secondFactorShown } = require('api-server/src/methods/helpers/ownerGate.ts');
    const key = { kind: 'key', permissions: all(), denied: [] };
    const setup = { kind: 'setup', permissions: all(), denied: [] };
    const peer = { kind: 'peer', permissions: all(), denied: [] };
    const proven = { ...session('platform', now), session: { ...session('platform', now).session, secondFactor: true } };
    // system.getAccess and the users routes (limited), the external-id release held elsewhere (redirect).
    for (const s of [key, setup]) {
      assert.strictEqual(isLimitedToThisCore(s), false, s.kind);
      assert.strictEqual(mayBeRedirected(s), true, s.kind);
    }
    for (const s of [session('platform', now), ...unknownKinds]) {
      assert.strictEqual(isLimitedToThisCore(s), true, s.kind);
      assert.strictEqual(mayBeRedirected(s), false, s.kind);
    }
    // The trusted-apps lockout guard: every subject but the admin key.
    assert.strictEqual(guardsPortalLockout(key), false);
    for (const s of [setup, session('platform', now), ...unknownKinds]) assert.strictEqual(guardsPortalLockout(s), true, s.kind);
    // The administrators' second factor: not needed for the key, setup, a peer call; proven by a session that passed it only.
    for (const s of [key, setup, peer]) assert.strictEqual(secondFactorShown(s), 'not-needed', s.kind);
    assert.strictEqual(secondFactorShown(proven), 'proven');
    assert.strictEqual(secondFactorShown(session('platform', now)), 'missing');
    for (const s of unknownKinds) assert.strictEqual(secondFactorShown({ ...s, session: { secondFactor: true } }), 'missing', s.kind);
  });

  it('[ASBK7] the audit access id of an act: each kind named, an unknown one `admin-unknown` (never the key\'s nor the setup session\'s), also for a kind named like an inherited member', () => {
    const { auditAs } = require('api-server/src/methods/helpers/adminAudit.ts');
    const idOf = (subject) => {
      const context = { adminSubject: subject, methodId: 'system.listUsers' };
      auditAs('subject')(context, {}, {}, () => {});
      return [context.access.id, context.auditIntegrityPayload.subject.via];
    };
    assert.deepStrictEqual(idOf({ kind: 'key', permissions: all(), denied: [] }), ['admin', 'admin-key']);
    assert.deepStrictEqual(idOf({ kind: 'setup', permissions: all(), denied: [] }), ['setup-session', 'setup']);
    assert.deepStrictEqual(idOf({ kind: 'peer', permissions: all(), denied: [] }), ['core-peer', 'peer']);
    assert.deepStrictEqual(idOf({ kind: 'token', userId: 'asbk-holder', tokenId: '0123456789abcdef', permissions: all(), denied: [] }), ['admin-token', 'admin-token']);
    for (const kind of ['some-later-kind', 'constructor', 'toString', '__proto__']) {
      assert.deepStrictEqual(idOf({ kind, permissions: all(), denied: [] }), ['admin-unknown', kind], kind);
    }
  });

  it('[ASBK8] "not a session" readings are pinned: a new one is a reviewed change (each of these fails closed)', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(require.resolve('api-server/src/methods/helpers/ownerGate.ts'), '../../../../..');
    const PINNED = {
      'api-server/src/methods/systemAdminErasure.ts': 1, // a step-up missing: refused
      'api-server/src/methods/systemAdminOps.ts': 1, // holdsPlatformWide: false
      'api-server/src/methods/systemAdminOauth.ts': 1, // scopes: none
      'api-server/src/methods/helpers/adminAudit.ts': 1, // grantGiving: no grant named
      'api-server/src/methods/helpers/ownerGate.ts': 1, // isStepUpMissing: missing
      'api-server/src/methods/helpers/reviewConflict.ts': 1, // a conflict
      'api-server/src/methods/systemPlatformConfig.ts': 1 // turnsOnOwnSecondFactor: no exception
    };
    const found = {};
    for (const dir of ['api-server/src', 'middleware/src', 'business/src']) {
      (function walk (d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.name.endsWith('.ts')) {
            const n = (fs.readFileSync(p, 'utf8').match(/kind\s*!==\s*'session'/g) ?? []).length;
            if (n > 0) found[path.relative(root, p)] = n;
          }
        }
      })(path.join(root, dir));
    }
    assert.deepStrictEqual(found, PINNED);
  });
});
