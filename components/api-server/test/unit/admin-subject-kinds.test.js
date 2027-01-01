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
});
