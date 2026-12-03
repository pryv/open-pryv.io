/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Tests for legacy service-register routes and invitation management.
 * Sequential — modifies platform state.
 */

/* global initTests, initCore, coreRequest, assert, config */

const { captureWarnings } = require('test-helpers/src/captureWarnings.ts');

describe('[RGLG] Legacy register routes + invitations', () => {
  let adminAccessKey;
  let testUser;
  let testEmail;
  let savedIntegrityCheck;

  before(async function () {
    this.timeout(30000);
    savedIntegrityCheck = process.env.DISABLE_INTEGRITY_CHECK;
    process.env.DISABLE_INTEGRITY_CHECK = '1';
    await initTests();
    await initCore();
    adminAccessKey = config.get('auth:adminAccessKey');

    // Register a test user for lookup tests
    testUser = 'lgtest' + Date.now().toString(36);
    testEmail = testUser + '@legacy-test.example.com';
    const regRes = await coreRequest.post('/users').send({
      appId: 'test-legacy',
      username: testUser,
      password: 'testpassw0rd',
      email: testEmail,
      insurancenumber: String(Math.floor(Math.random() * 90000) + 10000),
      language: 'en'
    });
    assert.ok(regRes.status === 201 || regRes.status === 200,
      `Registration failed: ${regRes.status} ${JSON.stringify(regRes.body)}`);
  });

  after(async function () {
    const { getUsersRepository } = require('business/src/users/index.ts');
    const usersRepository = await getUsersRepository();
    await usersRepository.deleteAll();
    if (savedIntegrityCheck != null) {
      process.env.DISABLE_INTEGRITY_CHECK = savedIntegrityCheck;
    } else {
      delete process.env.DISABLE_INTEGRITY_CHECK;
    }
  });

  // --- Email → username lookups ---

  describe('GET /reg/:email/username', () => {
    it('[LG01] must return username for known email', async () => {
      const res = await coreRequest.get(`/reg/${encodeURIComponent(testEmail)}/username`);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.username, testUser);
    });

    it('[LG02] must return 404 for unknown email', async () => {
      const res = await coreRequest.get('/reg/unknown-xyz@nowhere.com/username');
      assert.strictEqual(res.status, 404);
    });
  });

  describe('GET /reg/:email/uid (deprecated)', () => {
    it('[LG03] must return uid for known email', async () => {
      const res = await coreRequest.get(`/reg/${encodeURIComponent(testEmail)}/uid`);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.uid, testUser);
    });
  });

  // --- Server/core discovery ---

  describe('GET /reg/:uid/server', () => {
    it('[LG10] must redirect for known user', async () => {
      const res = await coreRequest.get(`/reg/${testUser}/server`).redirects(0);
      assert.strictEqual(res.status, 302);
    });

    it('[LG11] must return 404 for unknown user', async () => {
      const res = await coreRequest.get('/reg/unknown-user-xyz-999/server');
      assert.strictEqual(res.status, 404);
    });
  });

  describe('POST /reg/:uid/server', () => {
    it('[LG12] must return server and alias for known user', async () => {
      const res = await coreRequest.post(`/reg/${testUser}/server`);
      assert.strictEqual(res.status, 200);
      assert.ok(res.body.server, 'Expected server field');
      assert.ok(res.body.alias, 'Expected alias field');
    });

    it('[LG13] must return 404 for unknown user', async () => {
      const res = await coreRequest.post('/reg/unknown-user-xyz-999/server');
      assert.strictEqual(res.status, 404);
    });
  });

  // --- Admin: user details ---

  describe('GET /reg/admin/users/:username', () => {
    it('[LG20] must return user info with admin auth', async () => {
      const res = await coreRequest.get(`/reg/admin/users/${testUser}`)
        .set('Authorization', adminAccessKey);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.username, testUser);
    });

    it('[LG21] must return 404 for unknown user', async () => {
      const res = await coreRequest.get('/reg/admin/users/unknown-user-xyz-999')
        .set('Authorization', adminAccessKey);
      assert.strictEqual(res.status, 404);
    });

    it('[LG22] must reject without admin auth', async () => {
      const res = await coreRequest.get(`/reg/admin/users/${testUser}`);
      assert.strictEqual(res.status, 404);
    });
  });

  // --- Admin: servers ---

  describe('GET /reg/admin/servers', () => {
    it('[LG30] must return servers object with admin auth', async () => {
      const res = await coreRequest.get('/reg/admin/servers')
        .set('Authorization', adminAccessKey);
      assert.strictEqual(res.status, 200);
      assert.ok(res.body.servers, 'Expected servers object');
      assert.ok(typeof res.body.servers === 'object');
    });
  });

  // --- Invitations ---

  describe('GET /reg/admin/invitations', () => {
    it('[LG40] must return invitations list with admin auth', async () => {
      const res = await coreRequest.get('/reg/admin/invitations')
        .set('Authorization', adminAccessKey);
      assert.strictEqual(res.status, 200);
      assert.ok(Array.isArray(res.body.invitations), 'Expected invitations array');
    });
  });

  describe('GET /reg/admin/invitations/post', () => {
    it('[LG41] must generate invitation tokens', async () => {
      const res = await coreRequest.get('/reg/admin/invitations/post?count=3&message=test')
        .set('Authorization', adminAccessKey);
      assert.strictEqual(res.status, 200);
      assert.ok(Array.isArray(res.body.data), 'Expected data array');
      assert.strictEqual(res.body.data.length, 3);
      assert.ok(res.body.data[0].id, 'Token must have id');
      assert.ok(res.body.data[0].createdAt, 'Token must have createdAt');
    });

    it('[LG42] generated token is stored hashed: the raw token is not exposed in the listing, the entry appears under its hash', async () => {
      const crypto = require('node:crypto');
      const genRes = await coreRequest.get('/reg/admin/invitations/post?count=1&message=lg42-marker')
        .set('Authorization', adminAccessKey);
      const token = genRes.body.data[0].id; // raw token, shown once to the admin

      const listRes = await coreRequest.get('/reg/admin/invitations')
        .set('Authorization', adminAccessKey);
      // PlatformDB is replicated to every core, so the listing must never carry
      // a usable token. The raw token is not an id here.
      const rawLeak = listRes.body.invitations.find(t => t.id === token);
      assert.ok(!rawLeak, `raw token ${token} must not appear in the invitations listing`);
      // It is stored under its SHA-256, still discoverable by that key + metadata.
      const hashed = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
      const found = listRes.body.invitations.find(t => t.id === hashed);
      assert.ok(found, 'token must be listed under its hash');
      assert.strictEqual(found.description, 'lg42-marker');
      assert.strictEqual(found.keyHashed, undefined, 'internal keyHashed marker must not be exposed');
    });

    it('[LG43] generated tokens must be valid for registration check', async () => {
      const genRes = await coreRequest.get('/reg/admin/invitations/post?count=1')
        .set('Authorization', adminAccessKey);
      const token = genRes.body.data[0].id;

      const checkRes = await coreRequest.post('/access/invitationtoken/check')
        .send({ invitationtoken: token });
      assert.strictEqual(checkRes.status, 200);
      assert.strictEqual(checkRes.text, 'true');
    });

    it('[ADIV1] count must be an integer from 1 to 1000', async () => {
      for (const count of ['1001', '0', '-5', 'abc', '2.5']) {
        const res = await coreRequest.get('/reg/admin/invitations/post?count=' + count)
          .set('Authorization', adminAccessKey);
        assert.strictEqual(res.status, 400, count + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'invalid-parameters-format', count);
      }
      const res = await coreRequest.get('/reg/admin/invitations/post').set('Authorization', adminAccessKey);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.data.length, 1, 'one token when count is absent');
    });

    it('[ADIV2] the stored rows are capped as on /system/admin/invitations (409 invitations-limit); a description with a control character is refused; nothing written on a refusal', async () => {
      const { MAX_INVITATION_ROWS } = require('api-server/src/methods/helpers/invitationRules.ts');
      const platform = await require('platform').getPlatform();
      const before = (await platform.getAllInvitationTokens()).length;
      for (const message of ['line%0Abreak', 'bell%07', 'rtl%E2%80%AEoverride', 'x'.repeat(501)]) {
        const res = await coreRequest.get('/reg/admin/invitations/post?count=1&message=' + message).set('Authorization', adminAccessKey);
        assert.strictEqual(res.status, 400, message + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'invalid-parameters-format');
      }
      // The stored rows as the route reads them, without writing ten thousand rows.
      const rows = Array.from({ length: MAX_INVITATION_ROWS - 2 }, (_, i) => ({ id: String(i), consumedAt: i % 2 === 0 ? Date.now() : null }));
      const own = Object.hasOwn(platform, 'getAllInvitationTokens');
      const original = platform.getAllInvitationTokens;
      platform.getAllInvitationTokens = async () => rows;
      try {
        const refused = await coreRequest.get('/reg/admin/invitations/post?count=3').set('Authorization', adminAccessKey);
        assert.strictEqual(refused.status, 409, JSON.stringify(refused.body));
        assert.strictEqual(refused.body.error.id, 'invitations-limit');
        assert.deepStrictEqual(refused.body.error.data, { limit: MAX_INVITATION_ROWS, stored: MAX_INVITATION_ROWS - 2 });
        const admitted = await coreRequest.get('/reg/admin/invitations/post?count=2&message=adiv2').set('Authorization', adminAccessKey);
        assert.strictEqual(admitted.status, 200, 'up to the limit: ' + JSON.stringify(admitted.body));
      } finally {
        if (own) platform.getAllInvitationTokens = original;
        else delete platform.getAllInvitationTokens;
      }
      assert.strictEqual((await platform.getAllInvitationTokens()).length, before + 2, 'only the admitted ones were written');
    });

    it('[LG44] must reject without admin auth', async () => {
      const res = await coreRequest.get('/reg/admin/invitations/post?count=1');
      assert.strictEqual(res.status, 404);
    });

    it('[LG45] a wrong key answers 404 and logs a warning with the client IP but not the key', async () => {
      const nearMiss = adminAccessKey.slice(0, -1) + 'x';
      const capture = captureWarnings();
      let res;
      try {
        res = await coreRequest.get('/reg/admin/invitations').set('Authorization', nearMiss);
      } finally {
        capture.restore();
      }
      assert.strictEqual(res.status, 404);
      const warning = capture.warnings.find((w) => /Unauthorized attempt/.test(String(w.args[0])));
      assert.ok(warning != null, 'a warning is logged');
      assert.ok(typeof warning.args[1].ip === 'string' && warning.args[1].ip.length > 0, 'with the client IP');
      assert.ok(!JSON.stringify(warning.args).includes(nearMiss), 'never the key sent');
    });
  });

  // --- Invitation token consumption ---

  describe('[LGIC] invitation token consumption', () => {
    async function newToken () {
      const res = await coreRequest.get('/reg/admin/invitations/post?count=1')
        .set('Authorization', adminAccessKey);
      return res.body.data[0].id;
    }

    function registration (invitationToken, overrides = {}) {
      const username = 'lgic' + Math.random().toString(36).slice(2, 10);
      return Object.assign({
        appId: 'test-legacy',
        username,
        password: 'testpassw0rd',
        email: username + '@legacy-test.example.com',
        insurancenumber: String(Math.floor(Math.random() * 90000) + 10000),
        language: 'en',
        invitationToken
      }, overrides);
    }

    async function isValid (token) {
      const res = await coreRequest.post('/access/invitationtoken/check').send({ invitationtoken: token });
      return res.text === 'true';
    }

    it('[LG50] two concurrent registrations with one token: exactly one account is created', async () => {
      const token = await newToken();
      const bodies = [registration(token), registration(token)];
      const results = await Promise.all(bodies.map((b) => coreRequest.post('/users').send(b)));
      const statuses = results.map((r) => r.status).sort();
      assert.deepStrictEqual(statuses, [201, 400], JSON.stringify(results.map((r) => r.body)));
      const refused = results.find((r) => r.status === 400);
      assert.strictEqual(refused.body.error.id, 'invalid-operation');
      const { getUsersRepository } = require('business/src/users/index.ts');
      const usersRepository = await getUsersRepository();
      const created = await Promise.all(bodies.map((b) => usersRepository.usernameExists(b.username)));
      assert.strictEqual(created.filter(Boolean).length, 1, 'one account only');
      assert.strictEqual(await isValid(token), false, 'the token is consumed');
    });

    it('[LG51] a registration refused after the token check gives the token back', async () => {
      const token = await newToken();
      // the email is already taken: refused once the token is claimed
      let res = await coreRequest.post('/users').send(registration(token, { email: testEmail }));
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.strictEqual(await isValid(token), true, 'the token is still usable');
      res = await coreRequest.post('/users').send(registration(token));
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(await isValid(token), false);
    });

    it('[LG59] a registration whose account cannot be written gives the token back', async () => {
      const usersRepository = await require('business/src/users/index.ts').getUsersRepository();
      // Not through the API, whose checks are counted.
      const platform = await require('platform').getPlatform();
      const token = await newToken();
      const body = registration(token);
      usersRepository.createLocalUserData = async () => { throw new Error('injected write failure'); };
      let res;
      try {
        res = await coreRequest.post('/users').send(body);
      } finally {
        delete usersRepository.createLocalUserData;
      }
      assert.strictEqual(res.status, 500, JSON.stringify(res.body));
      assert.strictEqual(await platform.isInvitationTokenValid(token), true, 'the token is still usable');
      res = await coreRequest.post('/users').send(body);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(await platform.isInvitationTokenValid(token), false);
      // Deleted later, the account's token stays consumed.
      await usersRepository.deleteOne(await usersRepository.getUserIdForUsername(body.username), body.username);
      assert.strictEqual(await platform.isInvitationTokenValid(token), false);
    });

    function validate (body) {
      return coreRequest.post('/system/users/validate').set('Authorization', adminAccessKey).send(body);
    }

    async function dropReservation (username) {
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      await platform.deleteUser(username);
    }

    it('[LGV1] a token used by an admin pre-registration cannot be used again', async () => {
      const token = await newToken();
      const first = registration(token);
      const second = registration(token);
      try {
        let res = await validate({ username: first.username, invitationToken: token, uniqueFields: { email: first.email } });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.reservation, true);
        assert.strictEqual(await isValid(token), false, 'the token is consumed');

        res = await validate({ username: second.username, invitationToken: token, uniqueFields: { email: second.email } });
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.reservation, false);
        assert.strictEqual(res.body.error.id, 'invitationToken-invalid');

        res = await coreRequest.post('/users').send(second);
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.strictEqual(res.body.error.id, 'invalid-operation');
      } finally {
        await dropReservation(first.username);
      }
    });

    it('[LGV2] an admin pre-registration refuses a reserved name and keeps the token', async () => {
      const token = await newToken();
      const res = await validate({ username: 'pryv' + Math.random().toString(36).slice(2, 10), invitationToken: token, uniqueFields: {} });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.reservation, false);
      assert.strictEqual(res.body.error.id, 'item-already-exists');
      assert.ok(res.body.error.data.username != null, 'flags the username');
      assert.strictEqual(await isValid(token), true, 'a refused pre-registration does not consume the token');
    });

    it('[LGV6] an admin pre-registration refuses a name account creation would refuse, before reserving anything', async () => {
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      const suffix = Math.random().toString(36).slice(2, 8);
      // One token for every name: a refusal must leave it unused. Read on the
      // platform directly, not through the per-address budgeted check route.
      const token = await newToken();
      for (const username of ['Abcde' + suffix, 'ab.cd' + suffix, 'ab', '-abcd' + suffix, 'a'.repeat(61)]) {
        const email = 'lgv6-' + suffix + '-' + username.length + '@example.com';
        const res = await validate({ username, invitationToken: token, uniqueFields: { email } });
        assert.strictEqual(res.status, 400, username + ': ' + JSON.stringify(res.body));
        assert.strictEqual(res.body.reservation, false);
        assert.strictEqual(res.body.error.id, 'invalid-parameters-format');
        assert.strictEqual(await platform.isInvitationTokenValid(token), true, username + ': the token is kept');
        assert.ok((await platform.getUsersUniqueField('username', username)) == null, username + ': no username row');
        assert.ok((await platform.getUsersUniqueField('email', email)) == null, username + ': no email row');
      }
    });

    it('[LGV3] an admin pre-registration refused on a taken email keeps the token', async () => {
      const token = await newToken();
      const res = await validate({ username: registration(token).username, invitationToken: token, uniqueFields: { email: testEmail } });
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'item-already-exists');
      assert.strictEqual(await isValid(token), true, 'the token is still usable');
    });

    /**
     * Runs a pre-registration whose reservation of `failingField` is refused
     * (a concurrent claim passing the read-only check) or throws; the other
     * reservations go through. Answers the response and the platform rows
     * left for every field afterwards.
     */
    async function validateWithFailingField (failingField, how) {
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      const token = await newToken();
      const body = registration(token);
      const fields = { email: body.email, insurancenumber: body.insurancenumber, username: body.username };
      platform.setUserUniqueFieldIfNotExists = async function (username, field, value) {
        if (field === failingField) {
          if (how === 'throws') throw new Error('platform unavailable');
          return false;
        }
        return await Object.getPrototypeOf(platform).setUserUniqueFieldIfNotExists.call(platform, username, field, value);
      };
      let res;
      try {
        res = await validate({ username: body.username, invitationToken: token, uniqueFields: { email: body.email, insurancenumber: body.insurancenumber } });
      } finally {
        delete platform.setUserUniqueFieldIfNotExists;
      }
      const rows = {};
      for (const [field, value] of Object.entries(fields)) rows[field] = await platform.getUsersUniqueField(field, value);
      return { res, rows, token, body };
    }

    it('[LGV4] an admin pre-registration refused on a later field releases the fields it reserved before and keeps the token', async () => {
      // The username is reserved last: email and insurancenumber are written first.
      const { res, rows, token, body } = await validateWithFailingField('username', 'refused');
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.error.id, 'item-already-exists');
      assert.deepStrictEqual(res.body.error.data, { username: body.username });
      assert.deepStrictEqual(rows, { email: null, insurancenumber: null, username: null }, 'no reservation row is left behind');
      assert.strictEqual(await isValid(token), true, 'the token is still usable');
    });

    it('[LGV5] an admin pre-registration whose reservation fails releases the fields it reserved before and keeps the token', async () => {
      const { res, rows, token } = await validateWithFailingField('insurancenumber', 'throws');
      assert.strictEqual(res.status, 500, JSON.stringify(res.body));
      assert.deepStrictEqual(rows, { email: null, insurancenumber: null, username: null }, 'no reservation row is left behind');
      assert.strictEqual(await isValid(token), true, 'the token is still usable');
    });
  });

  describe('POST /access/invitationtoken/check', () => {
    it('[LG52] a platform failure answers 500 instead of crashing the worker', async () => {
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      platform.isInvitationTokenValid = async () => { throw new Error('platform unavailable'); };
      let res;
      try {
        res = await coreRequest.post('/access/invitationtoken/check').send({ invitationtoken: 'x' });
      } finally {
        delete platform.isInvitationTokenValid;
      }
      assert.strictEqual(res.status, 500);
      assert.strictEqual(typeof platform.isInvitationTokenValid, 'function', 'prototype method restored');
    });
  });
});
