/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
/* global initTests, initCore, coreRequest, assert, config */

/**
 * [PIRV] an admin pre-registration (`POST /system/users/validate`) reserves
 * the username as a unique row, kept once the account registers: the platform
 * integrity check takes it as the account's own, in cleartext and hashed
 * mode. A reservation of a name no account holds stays reported.
 */

describe('[PIRV] platform integrity: username reservation of a pre-registered account', function () {
  this.timeout(60000);
  let platform, platformDB, usersRepository, originalHasher;

  before(async function () {
    await initTests();
    await initCore();
    platform = require('platform').platform;
    platformDB = require('storages').platformDB;
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    originalHasher = platform._piiHasherForTests();
  });

  afterEach(function () {
    platform._setDependenciesForTests(platformDB, originalHasher);
  });

  const freshName = (prefix) => uniqueName(prefix, 20);

  function validate (username, email) {
    return coreRequest.post('/system/users/validate').set('Authorization', config.get('auth:adminAccessKey'))
      .send({ username, invitationToken: config.get('invitationTokens')?.[0] || 'any', uniqueFields: { email } });
  }

  async function errorsAbout (username) {
    const { errors } = await platform.checkIntegrity();
    return errors.filter((e) => e.includes(username) || e.includes(platform.hashFor('username', username)));
  }

  async function check (mode) {
    const username = freshName('pirv' + mode);
    const email = username + '@pirv.example.com';
    const orphan = freshName('pirvorphan');
    let userId = null;
    try {
      const reserved = await validate(username, email);
      assert.strictEqual(reserved.status, 200, JSON.stringify(reserved.body));
      assert.strictEqual(await platform.getUsersUniqueField('username', username), platform.hashFor('username', username), 'the reservation row');
      const res = await coreRequest.post('/users').send({
        appId: 'test-pirv',
        username,
        password: 'testpassw0rd',
        email,
        insurancenumber: '12345',
        language: 'en'
      });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      userId = await usersRepository.getUserIdForUsername(username);
      assert.strictEqual(await platform.getUsersUniqueField('username', username), platform.hashFor('username', username), 'kept after registration');
      assert.deepStrictEqual(await errorsAbout(username), []);

      // A reservation no account holds is still reported.
      assert.strictEqual((await validate(orphan, orphan + '@pirv.example.com')).status, 200);
      assert.ok((await errorsAbout(orphan)).length > 0, 'an account-less reservation is reported');
    } finally {
      await platform.deleteUser(orphan, null);
      if (userId != null) await usersRepository.deleteOne(userId, username);
      await platform.deleteUserCore(username);
    }
  }

  it('[PIRV1] hashed mode (the run\'s mode when hashed)', async function () {
    if (!platform.piiModeIsHashed) return this.skip();
    await check('h');
  });

  it('[PIRV2] cleartext mode', async function () {
    platform._setDependenciesForTests(platformDB, null);
    await check('c');
  });
});
