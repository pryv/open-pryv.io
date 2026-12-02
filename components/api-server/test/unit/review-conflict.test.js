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
 * [RCON] separation of duties in the OAuth review, decided on the owner's
 * home core only, from the owner's list of delegates and its memberships
 * (team members); any other core sends
 * the act there; a failed lookup or a cut list is never read as "no
 * relationship".
 */

describe('[RCON] review conflict of interest', function () {
  const { reviewConflictOf, conflictRefusal, DELEGATES_READ_LIMIT } = require('api-server/src/methods/helpers/reviewConflict.ts');

  const session = (userId) => ({ kind: 'session', userId, permissions: new Set(), denied: [] });
  const active = (delegate) => ({ status: 'active', delegate });

  /**
   * One core: `accounts` = id -> username of the accounts it holds;
   * `aliases` = former username -> id; `delegates` = id -> records;
   * `members` = id -> membership records. `failing`: a lookup name, or
   * `[name, nth]` to fail its nth call only.
   */
  function core ({ accounts = {}, aliases = {}, delegates = {}, members = {}, failing = null } = {}) {
    const calls = [];
    const count = {};
    const fail = (name) => {
      count[name] = (count[name] ?? 0) + 1;
      if (failing === name || (Array.isArray(failing) && failing[0] === name && failing[1] === count[name])) throw new Error('lookup down');
    };
    return {
      calls,
      lookups: {
        async usernameOf (id) { calls.push(['usernameOf', id]); fail('usernameOf'); return accounts[id] ?? null; },
        async userIdOf (name) {
          calls.push(['userIdOf', name]); fail('userIdOf');
          return Object.keys(accounts).find((id) => accounts[id] === name.toLowerCase()) ?? aliases[name.toLowerCase()] ?? null;
        },
        async delegatesOf (id) { calls.push(['delegatesOf', id]); fail('delegatesOf'); return delegates[id] ?? []; },
        async membersOf (id) { calls.push(['membersOf', id]); fail('membersOf'); return members[id] ?? []; }
      }
    };
  }

  it('[RCON1] the admin key, a setup session, a peer call and a client without owner are never in conflict; a session without account is never cleared', async () => {
    const c = core();
    for (const subject of [undefined, { kind: 'key' }, { kind: 'setup' }, { kind: 'peer' }]) {
      assert.deepEqual(await reviewConflictOf(subject, 'owner', c.lookups), { verdict: 'clear' });
    }
    assert.deepEqual(await reviewConflictOf(session('rev'), undefined, c.lookups), { verdict: 'clear' });
    assert.deepEqual(c.calls, []);
    assert.deepEqual(await reviewConflictOf({ kind: 'session' }, 'owner', c.lookups), { verdict: 'conflict', reason: 'delegation-unverified' });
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

  it('[RCON4] the owner\'s home core, a reviewer of another core: its id on an active record is refused, an unrelated one passes', async () => {
    const c = core({ accounts: { own: 'owner' }, delegates: { own: [active({ username: 'remote', hostSlug: 'core-a', userId: 'remote-id' })] } });
    assert.deepEqual(await reviewConflictOf(session('remote-id'), 'own', c.lookups), { verdict: 'conflict', reason: 'delegate-of-owner' });
    assert.deepEqual(await reviewConflictOf(session('stranger-id'), 'own', c.lookups), { verdict: 'clear' });
  });

  it('[RCON5] a record without the delegate\'s id: resolved on this core (aliases too); unresolvable while the reviewer is not here either: unverified', async () => {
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

  it('[RCON6] the owner on another core: 421 for every reviewer but the owner, whatever the reviewer\'s own records say (none read)', async () => {
    // The reviewer is an account of this core and acts for no account: still not decided here.
    const c = core({ accounts: { rev: 'reviewer' } });
    assert.deepEqual(await reviewConflictOf(session('rev'), 'remote-owner', c.lookups), { verdict: 'elsewhere' });
    assert.deepEqual(await reviewConflictOf(session('far-rev'), 'remote-owner', c.lookups), { verdict: 'elsewhere' });
    assert.ok(!c.calls.some(([name]) => name === 'delegatesOf' || name === 'membersOf'), 'no delegation record nor membership read off the owner\'s core');
  });

  it('[RCON7] fail closed: any lookup failing makes the verdict `unavailable` (never "no relationship")', async () => {
    const owner = { accounts: { own: 'owner', loc: 'local' }, delegates: { own: [active({ username: 'remote', hostSlug: 'core-a' })] } };
    for (const failing of ['usernameOf', 'delegatesOf', 'userIdOf', ['usernameOf', 2]]) {
      const c = core({ ...owner, failing });
      assert.deepEqual(await reviewConflictOf(session('far'), 'own', c.lookups), { verdict: 'unavailable' }, JSON.stringify(failing));
    }
  });

  it('[RCON8] a list cut at its read limit: unverified, even without a matching record in it', async () => {
    const many = Array.from({ length: DELEGATES_READ_LIMIT }, (_, i) => ({ status: 'invite', delegate: { username: 'n' + i, userId: 'u' + i } }));
    const c = core({ accounts: { own: 'owner' }, delegates: { own: many } });
    assert.deepEqual(await reviewConflictOf(session('stranger'), 'own', c.lookups), { verdict: 'conflict', reason: 'delegation-unverified' });
    const under = core({ accounts: { own: 'owner' }, delegates: { own: many.slice(1) } });
    assert.deepEqual(await reviewConflictOf(session('stranger'), 'own', under.lookups), { verdict: 'clear' });
  });

  it('[RCON9] the answers: 403 with the reason (data and message), 421 to the owner\'s home core, 503 when not checked, none when clear', () => {
    assert.equal(conflictRefusal({ verdict: 'clear' }, 'this application', { clientId: 'c' }), null);
    const r = conflictRefusal({ verdict: 'conflict', reason: 'delegate-of-owner' }, 'this application', { clientId: 'c' });
    assert.deepEqual([r.id, r.httpStatus, r.data], ['review-conflict-of-interest', 403, { clientId: 'c', reason: 'delegate-of-owner' }]);
    assert.ok(r.message.includes('(reason delegate-of-owner)'));
    const e = conflictRefusal({ verdict: 'elsewhere' }, 'the publisher row', { publisherUserId: 'p' });
    assert.deepEqual([e.id, e.httpStatus, e.data], ['not-home-core', 421, { publisherUserId: 'p', check: 'review-conflict' }]);
    const u = conflictRefusal({ verdict: 'unavailable' }, 'this application', { clientId: 'c' });
    assert.deepEqual([u.id, u.httpStatus, u.data], ['review-conflict-unavailable', 503, { clientId: 'c', check: 'review-conflict' }]);
  });

  const NOW = 1_800_000_000;

  it('[RCON10] the owner\'s home core: an active member (by id) is refused; another id, an expired membership and an owner without members are clear; memberships are not read when a delegate matched or off the owner\'s core', async () => {
    const c = core({
      accounts: { own: 'owner', bare: 'bare' },
      members: { own: [{ username: 'gone', userId: 'old', expires: NOW - 1 }, { username: 'later', userId: 'soon', expires: NOW + 60 }, { username: 'm', userId: 'mem' }] }
    });
    assert.deepEqual(await reviewConflictOf(session('mem'), 'own', c.lookups, NOW), { verdict: 'conflict', reason: 'member-of-owner' });
    assert.deepEqual(await reviewConflictOf(session('soon'), 'own', c.lookups, NOW), { verdict: 'conflict', reason: 'member-of-owner' }, 'not yet expired');
    assert.deepEqual(await reviewConflictOf(session('old'), 'own', c.lookups, NOW), { verdict: 'clear' }, 'expired');
    assert.deepEqual(await reviewConflictOf(session('other'), 'own', c.lookups, NOW), { verdict: 'clear' }, 'another id');
    assert.deepEqual(await reviewConflictOf(session('mem'), 'bare', c.lookups, NOW), { verdict: 'clear' }, 'an owner without members');
    // A delegate that is also a member: the delegation decides, memberships are not read.
    const both = core({ accounts: { own: 'owner' }, delegates: { own: [active({ username: 'd', userId: 'mem' })] }, members: { own: [{ username: 'm', userId: 'mem' }] } });
    assert.deepEqual(await reviewConflictOf(session('mem'), 'own', both.lookups, NOW), { verdict: 'conflict', reason: 'delegate-of-owner' });
    assert.ok(!both.calls.some(([name]) => name === 'membersOf'));
    const far = core({ members: { own: [{ username: 'm', userId: 'mem' }] } });
    assert.deepEqual(await reviewConflictOf(session('mem'), 'own', far.lookups, NOW), { verdict: 'elsewhere' });
    assert.ok(!far.calls.some(([name]) => name === 'membersOf'));
  });

  it('[RCON11] a membership without the member\'s id: resolved on this core (any case, aliases); unresolvable while the reviewer is not here either, or naming nobody: unverified', async () => {
    const c = core({ accounts: { own: 'owner', rev: 'reviewer', loc: 'local' }, members: { own: [{ username: 'Reviewer' }] } });
    assert.deepEqual(await reviewConflictOf(session('rev'), 'own', c.lookups, NOW), { verdict: 'conflict', reason: 'member-of-owner' }, 'local name, any case');
    assert.deepEqual(await reviewConflictOf(session('loc'), 'own', c.lookups, NOW), { verdict: 'clear' }, 'another local account');
    assert.deepEqual(await reviewConflictOf(session('far'), 'own', c.lookups, NOW), { verdict: 'clear' }, 'the member is local, the reviewer not: not it');
    const renamed = core({ accounts: { own: 'owner', rev: 'reviewer' }, aliases: { 'old-name': 'rev' }, members: { own: [{ username: 'Old-Name' }] } });
    assert.deepEqual(await reviewConflictOf(session('rev'), 'own', renamed.lookups, NOW), { verdict: 'conflict', reason: 'member-of-owner' }, 'a former username (alias)');
    const remote = core({ accounts: { own: 'owner', loc: 'local' }, members: { own: [{ username: 'remote' }] } });
    assert.deepEqual(await reviewConflictOf(session('loc'), 'own', remote.lookups, NOW), { verdict: 'clear' }, 'a local reviewer is not a remote member');
    assert.deepEqual(await reviewConflictOf(session('far'), 'own', remote.lookups, NOW), { verdict: 'conflict', reason: 'membership-unverified' });
    const nameless = core({ accounts: { own: 'owner', loc: 'local' }, members: { own: [{ userId: '' }] } });
    assert.deepEqual(await reviewConflictOf(session('loc'), 'own', nameless.lookups, NOW), { verdict: 'conflict', reason: 'membership-unverified' }, 'a record naming nobody');
    // A member by id is told as such even after a record that cannot be told apart.
    const both = core({ accounts: { own: 'owner' }, members: { own: [{ username: 'remote' }, { username: 'm', userId: 'far' }] } });
    assert.deepEqual(await reviewConflictOf(session('far'), 'own', both.lookups, NOW), { verdict: 'conflict', reason: 'member-of-owner' }, 'the id decides first');
  });

  it('[RCON14] the expiry boundary follows the platform\'s: a membership expires once now is past `expires`; a non-number `expires` counts as active', async () => {
    const c = core({ accounts: { own: 'owner' }, members: { own: [{ username: 'm', userId: 'mem', expires: NOW }] } });
    assert.deepEqual(await reviewConflictOf(session('mem'), 'own', c.lookups, NOW), { verdict: 'conflict', reason: 'member-of-owner' }, 'at the instant: still active');
    assert.deepEqual(await reviewConflictOf(session('mem'), 'own', c.lookups, NOW + 0.001), { verdict: 'clear' }, 'past it: expired');
    for (const expires of [null, '1', undefined]) {
      const odd = core({ accounts: { own: 'owner' }, members: { own: [{ username: 'm', userId: 'mem', expires }] } });
      assert.deepEqual(await reviewConflictOf(session('mem'), 'own', odd.lookups, NOW), { verdict: 'conflict', reason: 'member-of-owner' }, String(expires));
    }
  });

  it('[RCON12] fail closed: the memberships lookup failing makes the verdict `unavailable`', async () => {
    const c = core({ accounts: { own: 'owner' }, failing: 'membersOf' });
    assert.deepEqual(await reviewConflictOf(session('rev'), 'own', c.lookups, NOW), { verdict: 'unavailable' });
    const name = core({ accounts: { own: 'owner' }, members: { own: [{ username: 'remote' }] }, failing: 'userIdOf' });
    assert.deepEqual(await reviewConflictOf(session('rev'), 'own', name.lookups, NOW), { verdict: 'unavailable' }, 'a name lookup of a membership');
  });

  it('[RCON13] the answers for a member: 403 with the reason in data and message, nothing else in data', () => {
    for (const reason of ['member-of-owner', 'membership-unverified']) {
      const r = conflictRefusal({ verdict: 'conflict', reason }, 'this application', { clientId: 'c' });
      assert.deepEqual([r.id, r.httpStatus, r.data], ['review-conflict-of-interest', 403, { clientId: 'c', reason }]);
      assert.ok(r.message.includes('(reason ' + reason + ')'), r.message);
      const p = conflictRefusal({ verdict: 'conflict', reason }, 'the publisher row', { publisherUserId: 'p' });
      assert.deepEqual(p.data, { publisherUserId: 'p', reason });
    }
    const u = conflictRefusal({ verdict: 'unavailable' }, 'this application', { clientId: 'c' });
    assert.ok(!u.message.includes('acts for'), u.message);
  });
});
