/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, assert, cuid */

/**
 * [INVR] A registration with a stored invitation token marks the token
 * consumed by the new account's username token (in hashed mode, the default):
 * the platform store, replicated to every core, holds no plain username.
 */
describe('[INVR] registration: invitation consumer stored as the username token', function () {
  this.timeout(60_000);
  const DESCRIPTION = 'invr test token';
  let platform, platformDB, usersRepository;
  const created = [];

  before(async function () {
    await initTests();
    await initCore();
    platform = await require('platform').getPlatform();
    platformDB = require('storages').platformDB;
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
  });

  after(async function () {
    for (const row of await platformDB.getAllInvitationTokens()) {
      if (row.description === DESCRIPTION) await platformDB.deleteInvitationToken(row.id);
    }
    for (const username of created) {
      try {
        const id = await usersRepository.getUserIdForUsername(username);
        if (id != null) await usersRepository.deleteOne(id, username);
      } catch (_e) { /* best-effort */ }
    }
  });

  it('[INVR1] the consumed row names the account by its username token', async function () {
    const [token] = (await platform.generateInvitationTokens(1, 'invr', DESCRIPTION)).map((t) => t.id);
    const username = 'invr' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
    created.push(username);
    const res = await coreRequest.post('/users').send({
      appId: 'invr-app',
      username,
      password: 'invr-passw0rd',
      email: username + '@invr.example.com',
      insurancenumber: String(Math.floor(Math.random() * 90000) + 10000),
      language: 'en',
      invitationToken: token
    });
    assert.ok(res.status === 201 || res.status === 200, JSON.stringify(res.body));
    const row = (await platformDB.getAllInvitationTokens()).find((r) => r.description === DESCRIPTION);
    assert.equal(row.consumedBy, platform.hashFor('username', username));
    if (platform.piiModeIsHashed) assert.ok(!JSON.stringify(row).includes(username), 'no plain username in the row');
  });
});
