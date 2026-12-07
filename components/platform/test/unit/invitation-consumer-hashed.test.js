/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { Platform } = require('../../src/Platform.ts');
const { PiiHasher, PEPPER_BYTES } = require('../../src/PiiHasher.ts');
const { planInvitationConsumerRehash, applyInvitationConsumerRehash, rotateInvitationConsumers } = require('../../src/invitationConsumers.ts');

/**
 * In `piiMode: hashed` the platform store (replicated to every core) holds no
 * plain username: an invitation row names the account that consumed it by its
 * username token, as the other platform rows do. Rows written before (a plain
 * username) are rewritten by the PII migration tool, and re-assigned on rename
 * and delete meanwhile.
 */

const PEPPER = crypto.randomBytes(PEPPER_BYTES).toString('base64');

function makeFakePlatformDB () {
  const invitations = new Map(); // key -> info
  return {
    invitations,
    async createInvitationToken (key, info) { invitations.set(key, JSON.parse(JSON.stringify(info))); },
    async getInvitationToken (key) { return invitations.has(key) ? JSON.parse(JSON.stringify(invitations.get(key))) : null; },
    async getAllInvitationTokens () { return [...invitations.entries()].map(([id, info]) => ({ id, ...info })); },
    async deleteInvitationToken (key) { invitations.delete(key); },
    async claimInvitationToken (key, consumedBy, consumedAt) {
      const info = invitations.get(key);
      if (info == null || info.consumedBy != null) return false;
      Object.assign(info, { consumedBy, consumedAt });
      return true;
    },
    async releaseInvitationToken (key, consumedBy) {
      const info = invitations.get(key);
      if (info != null && info.consumedBy === consumedBy) { delete info.consumedBy; delete info.consumedAt; }
    },
    async reassignInvitationConsumer (from, to) {
      for (const info of invitations.values()) if (info.consumedBy === from) info.consumedBy = to;
    },
    async getAllForUser () { return []; },
    async getAllWithPrefix () { return []; }
  };
}

function makePlatform () {
  const platform = new Platform();
  const db = makeFakePlatformDB();
  const hasher = new PiiHasher(PEPPER);
  platform._setDependenciesForTests(db, hasher);
  return { platform, db, hasher };
}

const consumers = (db) => [...db.invitations.values()].map((info) => info.consumedBy);

describe('[INVH] invitation consumer stored as a username token in hashed mode', () => {
  it('[INVH1] consuming a token stores the username token, never the username', async () => {
    const { platform, db, hasher } = makePlatform();
    const raw = (await platform.generateInvitationTokens(1, 'admin', ''))[0].id;
    assert.equal(await platform.consumeInvitationToken(raw, 'invh-alice'), true);
    assert.deepEqual(consumers(db), [hasher.hashFor('username', 'invh-alice')]);
    assert.ok(!JSON.stringify([...db.invitations.values()]).includes('invh-alice'));
    // the admin listing shows the token
    assert.equal((await platform.getAllInvitationTokens())[0].consumedBy, hasher.hashFor('username', 'invh-alice'));
  });

  it('[INVH2] the claim of a pre-registration stores the token, and its release by name gives the token back', async () => {
    const { platform, db, hasher } = makePlatform();
    const raw = (await platform.generateInvitationTokens(1, 'admin', ''))[0].id;
    assert.equal(await platform.claimInvitationToken(raw, 'invh-bob'), 'claimed');
    assert.deepEqual(consumers(db), [hasher.hashFor('username', 'invh-bob')]);
    await platform.releaseInvitationToken(raw, 'invh-bob');
    assert.deepEqual(consumers(db), [undefined]);
    assert.equal(await platform.isInvitationTokenValid(raw), true);
  });

  it('[INVH3] rename and delete re-assign the token-named rows and the rows still naming the plain username', async () => {
    const { platform, db, hasher } = makePlatform();
    const [a, b] = (await platform.generateInvitationTokens(2, 'admin', '')).map((t) => t.id);
    await platform.consumeInvitationToken(a, 'invh-old');
    // a row written before the change: the plain username
    const legacyKey = [...db.invitations.keys()].find((k) => db.invitations.get(k).consumedBy == null);
    Object.assign(db.invitations.get(legacyKey), { consumedBy: 'invh-old', consumedAt: 1 });
    assert.equal(await platform.isInvitationTokenValid(b), false);

    await platform.renameUser('invh-old', 'invh-new');
    assert.deepEqual(consumers(db), [hasher.hashFor('username', 'invh-new'), hasher.hashFor('username', 'invh-new')]);

    await platform.deleteUser('invh-new');
    assert.deepEqual(consumers(db), ['(deleted)', '(deleted)']);
  });

  it('[INVH4] the migration rewrites plain consumers to tokens, skips tokens and deleted rows, and is idempotent', async () => {
    const db = makeFakePlatformDB();
    const hasher = new PiiHasher(PEPPER);
    const carolToken = hasher.hashFor('username', 'invh-carol');
    db.invitations.set('k1', { consumedBy: 'invh-carol', consumedAt: 1 });
    db.invitations.set('k2', { consumedBy: 'invh-carol', consumedAt: 2 });
    db.invitations.set('k3', { consumedBy: carolToken, consumedAt: 3 });
    db.invitations.set('k4', { consumedBy: '(deleted)', consumedAt: 4 });
    db.invitations.set('k5', { createdAt: 5 });

    const plan = await planInvitationConsumerRehash(db);
    assert.deepEqual([...plan.consumers.entries()], [['invh-carol', 2]]);
    assert.equal(plan.alreadyHashed, 2);
    // a dry run stops at the plan: nothing written yet
    assert.equal(db.invitations.get('k1').consumedBy, 'invh-carol');

    assert.equal(await applyInvitationConsumerRehash(db, hasher, plan), 2);
    assert.deepEqual(['k1', 'k2', 'k3', 'k4', 'k5'].map((k) => db.invitations.get(k).consumedBy),
      [carolToken, carolToken, carolToken, '(deleted)', undefined]);

    const again = await planInvitationConsumerRehash(db);
    assert.equal(again.consumers.size, 0);
    assert.equal(again.alreadyHashed, 4);
    assert.equal(await applyInvitationConsumerRehash(db, hasher, again), 0);
  });

  it('[INVH5] a pepper rotation re-keys the consumers of the given accounts only, counts without writing in a dry run, and is idempotent', async () => {
    const db = makeFakePlatformDB();
    const oldHasher = new PiiHasher(PEPPER);
    const newHasher = new PiiHasher(crypto.randomBytes(PEPPER_BYTES).toString('base64'));
    const oldDan = oldHasher.hashFor('username', 'invh-dan');
    const newDan = newHasher.hashFor('username', 'invh-dan');
    const oldEve = oldHasher.hashFor('username', 'invh-eve'); // hosted by another core: not in the map
    db.invitations.set('k1', { consumedBy: oldDan, consumedAt: 1 });
    db.invitations.set('k2', { consumedBy: oldDan, consumedAt: 2 });
    db.invitations.set('k3', { consumedBy: oldEve, consumedAt: 3 });
    db.invitations.set('k4', { consumedBy: '(deleted)', consumedAt: 4 });
    db.invitations.set('k5', { createdAt: 5 });
    const rekeys = new Map([[oldDan, newDan]]);
    const state = () => ['k1', 'k2', 'k3', 'k4', 'k5'].map((k) => db.invitations.get(k).consumedBy);

    assert.deepEqual(await rotateInvitationConsumers(db, rekeys, true), { rows: 2, accounts: 1 });
    assert.deepEqual(state(), [oldDan, oldDan, oldEve, '(deleted)', undefined]);

    assert.deepEqual(await rotateInvitationConsumers(db, rekeys, false), { rows: 2, accounts: 1 });
    assert.deepEqual(state(), [newDan, newDan, oldEve, '(deleted)', undefined]);

    assert.deepEqual(await rotateInvitationConsumers(db, rekeys, false), { rows: 0, accounts: 0 });
    assert.deepEqual(state(), [newDan, newDan, oldEve, '(deleted)', undefined]);
  });
});
