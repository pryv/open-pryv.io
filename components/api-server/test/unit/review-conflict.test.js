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
 * [RCON] separation of duties in the OAuth review, decided from the facts of
 * one core: the owner's home core reads the owner's delegates, the
 * reviewer's home core the accounts the reviewer acts for, any other core
 * sends the act to the owner's home core; a failed lookup is never read as
 * "no relationship".
 */

describe('[RCON] review conflict of interest', function () {
  const { reviewConflictOf, conflictRefusal } = require('api-server/src/methods/helpers/reviewConflict.ts');

  const session = (userId) => ({ kind: 'session', userId, permissions: new Set(), denied: [] });
  const active = (delegate) => ({ status: 'active', delegate });

  /**
   * One core: `accounts` = id -> username of the accounts it holds;
   * `delegates` / `controlled` = id -> records.
   */
  function core ({ accounts = {}, delegates = {}, controlled = {}, failing = null } = {}) {
    const calls = [];
    const fail = (name) => { if (failing === name) throw new Error('lookup down'); };
    return {
      calls,
      lookups: {
        async usernameOf (id) { calls.push(['usernameOf', id]); fail('usernameOf'); return accounts[id] ?? null; },
        async userIdOf (name) {
          calls.push(['userIdOf', name]); fail('userIdOf');
          return Object.keys(accounts).find((id) => accounts[id] === name.toLowerCase()) ?? null;
        },
        async delegatesOf (id) { calls.push(['delegatesOf', id]); fail('delegatesOf'); return delegates[id] ?? []; },
        async controlledOf (id) { calls.push(['controlledOf', id]); fail('controlledOf'); return controlled[id] ?? []; }
      }
    };
  }

  it('[RCON1] the admin key, a setup session, a peer call and a client without owner are never in conflict; nothing is looked up', async () => {
    const c = core();
    for (const subject of [undefined, { kind: 'key' }, { kind: 'setup' }, { kind: 'peer' }, { kind: 'session' }]) {
      assert.deepEqual(await reviewConflictOf(subject, 'owner', c.lookups), { verdict: 'clear' });
    }
    assert.deepEqual(await reviewConflictOf(session('rev'), undefined, c.lookups), { verdict: 'clear' });
    assert.deepEqual(c.calls, []);
  });

  it('[RCON2] the owner itself is refused on every core, without a lookup', async () => {
    const c = core();
    assert.deepEqual(await reviewConflictOf(session('own'), 'own', c.lookups), { verdict: 'conflict', reason: 'own-account' });
    assert.deepEqual(c.calls, []);
  });

  it('[RCON3] the owner\'s home core: an active delegate (by id) is refused, an invited, stale or other one is not', async () => {
    const c = core({
      accounts: { own: 'owner' },
      delegates: { own: [{ status: 'invite', delegate: { username: 'x', userId: 'inv' } }, { status: 'stale', delegate: { username: 'y', userId: 'old' } }, active({ username: 'z', userId: 'dlg' })] }
    });
    assert.deepEqual(await reviewConflictOf(session('dlg'), 'own', c.lookups), { verdict: 'conflict', reason: 'delegate-of-owner' });
    for (const id of ['inv', 'old', 'other']) assert.deepEqual(await reviewConflictOf(session(id), 'own', c.lookups), { verdict: 'clear' }, id);
  });

  it('[RCON4] the owner\'s home core, a reviewer of another core (two cores): its id on an active record is refused, an unrelated one passes', async () => {
    // This core holds the owner only; the reviewers' accounts are on another core.
    const c = core({ accounts: { own: 'owner' }, delegates: { own: [active({ username: 'remote', hostSlug: 'core-a', userId: 'remote-id' })] } });
    assert.deepEqual(await reviewConflictOf(session('remote-id'), 'own', c.lookups), { verdict: 'conflict', reason: 'delegate-of-owner' });
    assert.deepEqual(await reviewConflictOf(session('stranger-id'), 'own', c.lookups), { verdict: 'clear' });
  });

  it('[RCON5] a record naming its delegate by username only: resolved on this core; unresolvable while the reviewer is not here either: refused as unverified', async () => {
    const c = core({ accounts: { own: 'owner', rev: 'reviewer', loc: 'local' }, delegates: { own: [active({ username: 'Reviewer', hostSlug: 'here' })] } });
    assert.deepEqual(await reviewConflictOf(session('rev'), 'own', c.lookups), { verdict: 'conflict', reason: 'delegate-of-owner' }, 'local name, any case');
    assert.deepEqual(await reviewConflictOf(session('loc'), 'own', c.lookups), { verdict: 'clear' }, 'another local account');
    assert.deepEqual(await reviewConflictOf(session('far'), 'own', c.lookups), { verdict: 'clear' }, 'the delegate is local, the reviewer not: not it');
    const remote = core({ accounts: { own: 'owner', loc: 'local' }, delegates: { own: [active({ username: 'remote', hostSlug: 'core-a' })] } });
    assert.deepEqual(await reviewConflictOf(session('loc'), 'own', remote.lookups), { verdict: 'clear' }, 'a local reviewer is not a remote delegate');
    assert.deepEqual(await reviewConflictOf(session('far'), 'own', remote.lookups), { verdict: 'conflict', reason: 'delegation-unverified' });
    const nameless = core({ accounts: { own: 'owner', loc: 'local' }, delegates: { own: [active({ hostSlug: 'core-a' })] } });
    assert.deepEqual(await reviewConflictOf(session('loc'), 'own', nameless.lookups), { verdict: 'conflict', reason: 'delegation-unverified' }, 'a record naming nobody');
  });

  it('[RCON6] the reviewer\'s home core, the owner on another core (two cores): acting for no account of another core passes, else the owner\'s home core decides', async () => {
    const free = core({ accounts: { rev: 'reviewer', grp: 'group' }, controlled: { rev: [{ status: 'active', controlled: { username: 'group' } }, { status: 'stale', controlled: { username: 'far' } }] } });
    assert.deepEqual(await reviewConflictOf(session('rev'), 'remote-owner', free.lookups), { verdict: 'clear' });
    const bound = core({ accounts: { rev: 'reviewer' }, controlled: { rev: [{ status: 'active', controlled: { username: 'far' } }] } });
    assert.deepEqual(await reviewConflictOf(session('rev'), 'remote-owner', bound.lookups), { verdict: 'elsewhere' });
    // Neither account here.
    assert.deepEqual(await reviewConflictOf(session('far-rev'), 'remote-owner', core().lookups), { verdict: 'elsewhere' });
  });

  it('[RCON7] fail closed: a lookup that fails throws (never read as "no relationship")', async () => {
    for (const failing of ['usernameOf', 'delegatesOf']) {
      const c = core({ accounts: { own: 'owner' }, failing });
      await assert.rejects(reviewConflictOf(session('rev'), 'own', c.lookups), /lookup down/, failing);
    }
    const c = core({ accounts: { rev: 'reviewer' }, failing: 'controlledOf' });
    await assert.rejects(reviewConflictOf(session('rev'), 'remote-owner', c.lookups), /lookup down/);
  });

  it('[RCON8] the answers: 403 with the reason and the object, 421 to the owner\'s home core, none when clear', () => {
    assert.equal(conflictRefusal({ verdict: 'clear' }, 'this application', { clientId: 'c' }), null);
    const r = conflictRefusal({ verdict: 'conflict', reason: 'delegate-of-owner' }, 'this application', { clientId: 'c' });
    assert.deepEqual([r.id, r.httpStatus, r.data], ['review-conflict-of-interest', 403, { clientId: 'c', reason: 'delegate-of-owner' }]);
    assert.ok(r.message.includes('delegate-of-owner'));
    const e = conflictRefusal({ verdict: 'elsewhere' }, 'the publisher row', { publisherUserId: 'p' });
    assert.deepEqual([e.id, e.httpStatus, e.data], ['not-home-core', 421, { publisherUserId: 'p', check: 'review-conflict' }]);
  });
});
