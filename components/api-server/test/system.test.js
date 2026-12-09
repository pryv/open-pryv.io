/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useNock } = require('test-helpers/src/nockScope.ts');
require('test-helpers/src/api-server-tests-config.ts');
const async = require('async');
const assert = require('node:assert');
const request = require('superagent');
const timestamp = require('unix-timestamp');
const _ = require('lodash');
const { promisify } = require('util');
const os = require('os');
const fs = require('fs');
const { setTimeout } = require('timers/promises');

require('./test-helpers');
const helpers = require('./helpers');
const ErrorIds = require('errors').ErrorIds;
const server = helpers.dependencies.instanceManager;
const methodsSchema = require('../src/schema/systemMethods.ts');
const validation = helpers.validation;
const encryption = require('utils').encryption;
const testData = helpers.dynData({ prefix: 'syst' });
const { getUsersRepository } = require('business/src/users/index.ts');
const { databaseFixture, pollUntil } = require('test-helpers');
const { produceStorageConnection } = require('./test-helpers');
const charlatan = require('charlatan');
const cuid = require('cuid');
const { getConfig } = require('@pryv/boiler');
const { getPlatform } = require('platform');
const accessIndex = require('platform/src/accessIndex.ts');

require('date-utils');

describe('[SYRO] system route', function () {
  // No useNock(): this suite mocks nothing, and its requests go to a real
  // spawned server, which nock would otherwise route through its mock socket.

  let fixtures;
  let username;
  let config;

  // Uses DynamicInstanceManager. Outer `server =
  // helpers.dependencies.instanceManager` (line 24) is the live target
  // — no inner shadowing. Callsites use `helpers.request(server.url)`
  // and `server.url` (property) rather than the legacy ProcessProxy
  // `server.request()` and `server.url()` method.
  before(async function () {
    config = await getConfig();
    fixtures = databaseFixture(await produceStorageConnection());
    username = 'system-test';
    await server.ensureStartedAsync(helpers.dependencies.settings);
  });
  after(async () => {
    await fixtures.clean();
    await testData.cleanup();
  });

  before(async () => {
    await fixtures.user(username, {});
  });

  it('[JT1A] should parse correctly usernames starting with "system"', async () => {
    const res = await helpers.request(server.url).get('/' + username + '/events')
      .set('authorization', 'dummy');
    assert.ok(res.body.error);
    assert.strictEqual(res.body.error.id, 'invalid-access-token');
  });

  it('[CHEK] System check Platform integrity ', async () => {
    const res = await request.get(new URL('/system/check-platform-integrity', server.url).toString())
      .set('authorization', config.get('auth:adminAccessKey'));
    assert.ok(res.body.checks);
    const checkLength = 2;
    assert.strictEqual(res.body.checks.length, checkLength);
    for (let i = 0; i < checkLength; i++) {
      const check = res.body.checks[i];
      assert.ok(check.title);
      assert.ok(check.infos);
      assert.ok(check.errors);
      assert.strictEqual(check.errors.length, 0);
    }
  });

  describe('[SY01] DELETE /mfa', () => {
    let username, userId, mfaPath, profilePath, res, profileRes, token, restOfProfile;

    before(async () => {
      username = charlatan.Lorem.characters(10);
      token = cuid();
      mfaPath = `/system/users/${username}/mfa`;
      profilePath = `/${username}/profile/private`;
      restOfProfile = { restOfProfile: { something: '123' } };
      const user = await fixtures.user(username);
      userId = user.attrs.id;
      await user.access({
        type: 'personal',
        token
      });
      await user.session(token);
      // MFA state is not writable through the profile methods, so it is seeded
      // in storage. A public profile is stored FIRST, so a reset that does not
      // target the private profile explicitly would hit the wrong row.
      const profileStorage = (await require('storage').getStorageLayer()).profile;
      const insert = (item) => new Promise((resolve, reject) =>
        profileStorage.insertOne({ id: userId, username }, item, (err) => err ? reject(err) : resolve()));
      await insert({ id: 'public', data: { shown: 'yes' } });
      await insert({
        id: 'private',
        data: {
          mfa: { content: { phone: '123' }, recoveryCodes: ['1', '2', '3'] },
          mfaThrottle: { failures: 2, lastFailureAt: 1, notBefore: 0 },
          restOfProfile
        }
      });
    });
    before(async () => {
      res = await helpers.request(server.url)
        .del(mfaPath)
        .set('authorization', config.get('auth:adminAccessKey'));
      profileRes = await helpers.request(server.url).get(profilePath).set('authorization', token);
    });
    it('[1V4D] should return 204', () => {
      assert.equal(res.status, 204);
    });
    it('[3HE9] should delete the user\'s "mfa" and "mfaThrottle" from the stored private profile', async () => {
      // Read in storage: the profile methods never return these keys.
      const profileStorage = (await require('storage').getStorageLayer()).profile;
      const stored = await new Promise((resolve, reject) => profileStorage.findOne({ id: userId, username }, { id: 'private' }, null,
        (err, item) => err ? reject(err) : resolve(item)));
      assert.equal(stored.data.mfa, undefined);
      assert.equal(stored.data.mfaThrottle, undefined);
    });
    it('[I2PU] should not delete anything else in the profile', () => {
      assert.deepEqual(profileRes.body.profile.restOfProfile, restOfProfile);
    });
    it('[SYM3] should leave the other profiles alone', async () => {
      const pub = await helpers.request(server.url).get(`/${username}/profile/public`).set('authorization', token);
      assert.deepEqual(pub.body.profile, { shown: 'yes' });
    });
  });
});

describe('[SYER] system (ex-register)', function () {
  useNock();

  let fixtures;

  // Several tests restart the server child process with new settings; a
  // restart under load can outlast 5 s.
  this.timeout(20_000);
  function basePath () {
    return new URL('/system', server.url).toString();
  }

  before(async function () {
    // Explicit DIM start. In sequential mode another Pattern-A test
    // would have started DIM earlier and left it running (cross-file
    // state). In parallel mode each file is its own worker, so [SYER]
    // must start its own server.
    await server.ensureStartedAsync(helpers.dependencies.settings);
    fixtures = databaseFixture(await produceStorageConnection());
    await fixtures.context.cleanEverything();
  });

  beforeEach(function (done) {
    async.series([
      testData.resetUsers,
      testData.resetAccesses
    ], done);
  });

  after(async function () {
    await fixtures.context.cleanEverything();
  });
  // NOTE: because we mock the email sending service for user creation and to
  // keep test code simple, test order is important. The first test configures
  // the mock service in order to test email sending, the second one
  // reconfigures it so that it just replies OK for subsequent tests.
  // DEPRECATED: remove (along with all other references to `create-user`) after all reg servers updated
  describe('[SY02] POST /create-user (DEPRECATED)', function () {
    function path () {
      return basePath() + '/create-user';
    }
    function post (data, callback) {
      return request.post(path())
        .set('authorization', helpers.dependencies.settings.auth.adminAccessKey)
        .send(data)
        .end(callback);
    }

    const newUserPassword = '1l0v3p0t1r0nZ';
    const newUserData = {
      username: 'mr-dupotager',
      passwordHash: encryption.hashSync(newUserPassword),
      email: 'dupotager@test.com',
      language: 'fr'
    };

    describe('[SY03] when email sending really works', function () {
      before(async function () {
        await fixtures.context.cleanEverything();
      });
      it('[FUTR] must create a new user with the sent data, sending a welcome email', async function () {
        const settings = structuredClone(helpers.dependencies.settings);
        settings.services.email.sendWelcome = true;
        // This child server's IPC channel leads to the test runner, not to a
        // cluster master: the mail breaker's counter would wait for its 5 s
        // store timeout (then let the mail go) before sending.
        settings.services.email.maxPerHour = 0;

        let mailSent = false;

        // setup mail server mock
        helpers.instanceTestSetup.set(settings, {
          context: settings.services.email,
          execute: function () {
            require('nock')(this.context.url)
              .post('')
              .reply(200, function (uri, body) {
                const assert = require('assert');
                assert.equal(body.message.global_merge_vars[0].content, 'mr-dupotager', 'mail server mock is expecting mr-dupotager');
                assert.match(body.template_name, /welcome/, 'mr-dupotager', 'mail server mock is expecting welcom in message body');
                this.context.testNotifier.emit('mail-sent1');
              }.bind(this));
          }
        });
        // fetch notification from server process
        server.once('mail-sent1', function () {
          mailSent = true;
        });
        await (new Promise(server.ensureStarted.bind(server, settings)));

        const usersRepository = await getUsersRepository();
        const originalUsers = await usersRepository.getAll();

        const originalCount = originalUsers.length;
        // create user
        const postAsync = promisify(post);
        const res = await postAsync(newUserData);
        validation.check(res, {
          status: 201,
          schema: methodsSchema.createUser.result
        });
        await setTimeout(1000);
        assert.strictEqual(mailSent, true);

        // getUpdatedUsers
        const users = await usersRepository.getAll(true);
        assert.strictEqual(users.length, originalCount + 1, 'users');

        const expected = structuredClone(newUserData);
        expected.storageUsed = { dbDocuments: 0, attachedFiles: 0 };
        const actual = _.find(users, function (user) {
          return user.username === newUserData.username;
        });
        validation.checkStoredItem(actual.getAccountWithId(), 'user');
        // password hash is not retrieved with getAll
        delete expected.passwordHash;
        const account = actual.getReadableAccount();
        account.username = newUserData.username;
        assert.deepStrictEqual(account, expected);
      });
    });

    // Clean up 'mr-dupotager' between tests since each one re-creates the same user
    beforeEach(async function () {
      const usersRepository = await getUsersRepository();
      const userId = await usersRepository.getUserIdForUsername(newUserData.username);
      if (userId) {
        await usersRepository.deleteOne(userId, newUserData.username);
      }
    });

    it('[0G7C] must not send a welcome email if mailing is deactivated', function (done) {
      const settings = structuredClone(helpers.dependencies.settings);
      // The welcome mail itself is on: only the whole-feature switch stops it.
      settings.services.email.sendWelcome = true;
      settings.services.email.enabled = false;
      testWelcomeMailNotSent(settings, done);
    });
    it('[TWBF] must not send a welcome email if welcome mail is deactivated', function (done) {
      const settings = structuredClone(helpers.dependencies.settings);
      settings.services.email.enabled = true;
      settings.services.email.sendWelcome = false;
      testWelcomeMailNotSent(settings, done);
    });

    function testWelcomeMailNotSent (settings, callback) {
      // As in [FUTR]: no breaker wait before a send.
      settings.services.email.maxPerHour = 0;
      let mailSent = false;
      // setup mail server mock (the endpoint [FUTR] receives the mail on)
      helpers.instanceTestSetup.set(settings, {
        context: settings.services.email,
        execute: function () {
          require('nock')(this.context.url).post('')
            .reply(200, function () {
              this.context.testNotifier.emit('mail-sent2');
            }.bind(this));
        }
      });

      // fetch notification from server process
      const onMail = function () { mailSent = true; };
      server.once('mail-sent2', onMail);

      async.series([
        server.ensureStarted.bind(server, settings),
        function registerNewUser (stepDone) {
          const newUserDataExpected = structuredClone(newUserData);
          post(newUserDataExpected, function (err, res) {
            assert.ok(err == null);
            validation.check(res, {
              status: 201,
              schema: methodsSchema.createUser.result
            });

            stepDone();
          });
        },
        // The welcome mail goes out after the answer: give it the time [FUTR] gives it.
        function waitForMail (stepDone) {
          globalThis.setTimeout(stepDone, 1000);
        },
        function checkNoMail (stepDone) {
          server.removeListener('mail-sent2', onMail);
          if (mailSent) return stepDone(new Error('Welcome email should not be sent!'));
          stepDone();
        }
      ], callback);
    }

    describe('[SY04] when it just replies OK', function () {
      before(server.ensureStarted.bind(server, helpers.dependencies.settings));

      it('[BKL2] must refuse the reserved username "backloop", creating and reserving nothing',
        async function () {
          const settings = structuredClone(helpers.dependencies.settings);

          assert.strictEqual(process.env.NODE_ENV, 'test');

          // setup mail server mock, persisting over the next tests
          helpers.instanceTestSetup.set(settings, {
            context: settings.services.email,
            execute: function () {
              require('nock')(this.context.url).persist()
                .post(this.context.sendMessagePath)
                .reply(200);
            }
          });

          await (new Promise(server.ensureStarted.bind(server, settings)));

          const usersRepository = await getUsersRepository();
          const originalUsers = await usersRepository.getAll();
          const originalCount = originalUsers.length;

          // create user
          const data = {
            username: 'backloop',
            passwordHash: encryption.hashSync('youpi'),
            email: 'backloop@backloop.dev',
            language: 'fr'
          };
          const postAsync2 = promisify(post);
          try {
            await postAsync2(data);
            throw new Error('The response should not be successful');
          } catch (err) {
            validation.checkError(err.response, {
              status: 409,
              id: ErrorIds.ItemAlreadyExists,
              data: { username: 'backloop' }
            });
          }

          const users = await usersRepository.getAll();
          assert.strictEqual(users.length, originalCount, 'users');
          const platform = await getPlatform();
          assert.strictEqual(await platform.getUsersUniqueField('email', data.email), null, 'email not reserved');
          assert.strictEqual(await platform.getUserCore('backloop'), null, 'no name->core row');
        });

      it('[VGF5] must return a correct 400 error if the sent data is badly formatted', function (done) {
        // eslint-disable-next-line n/handle-callback-err
        post({ badProperty: 'bad value' }, function (err, res) {
          validation.checkErrorInvalidParams(res, done);
        });
      });

      it('[ABI5] must return a correct 400 error if the language property is above 5 characters', function (done) {
        const newUserDataExpected = structuredClone(newUserData);
        // eslint-disable-next-line n/handle-callback-err
        post(_.assignIn(newUserDataExpected, { language: 'abcdef' }), function (err, res) {
          validation.checkErrorInvalidParams(res, done);
        });
      });

      it('[OVI4] must return a correct 400 error if the language property is the empty string', function (done) {
        const newUserDataExpected = structuredClone(newUserData);
        // eslint-disable-next-line n/handle-callback-err
        post(_.assignIn(newUserDataExpected, { language: '' }), function (err, res) {
          validation.checkErrorInvalidParams(res, done);
        });
      });

      it('[RD13] must return a correct 400 error if a user with the same user name already exists',
        async function () {
          const data = {
            username: testData.users[0].username,
            passwordHash: '$-1s-b4d-f0r-U',
            email: 'roudoudou@choupinou.ch',
            language: 'fr'
          };
          const postAsync3 = promisify(post);
          try {
            await postAsync3(data);
            throw new Error('The response should not be successful');
          } catch (err) {
            validation.checkError(err.response, {
              status: 409,
              id: ErrorIds.ItemAlreadyExists,
              data: { username: data.username }
            });
          }
        });

      it('[NPJE] must return a correct 400 error if a user with the same email address already exists', async () => {
        const existingUser = await fixtures.user(charlatan.Lorem.characters(10));
        const data = {
          username: charlatan.Lorem.characters(10),
          passwordHash: '$-1s-b4d-f0r-U',
          email: existingUser.attrs.email,
          language: 'fr'
        };

        const postAsync4 = promisify(post);
        try {
          await postAsync4(data);
          assert.fail('should have thrown');
        } catch (err) {
          assert.equal(err.response.status, 409);
          assert.equal(err.response.body.error.id, ErrorIds.ItemAlreadyExists);
          assert.deepEqual(err.response.body.error.data, { email: data.email });
        }
      });

      it('[Y5JB] must return a correct 404 error when authentication is invalid', function (done) {
        const newUserDataExpected = structuredClone(newUserData);
        request
          .post(path())
          .set('authorization', 'bad-key').send(newUserDataExpected)
          // eslint-disable-next-line n/handle-callback-err
          .end(function (err, res) {
            validation.checkError(res, {
              status: 404,
              id: ErrorIds.UnknownResource
            }, done);
          });
      });

      it('[GF3L] must return a correct error if the content type is wrong', function (done) {
        request.post(path())
          .set('authorization', helpers.dependencies.settings.auth.adminAccessKey)
          .set('Content-Type', 'application/Jssdlfkjslkjfon') // <-- case error
          // eslint-disable-next-line n/handle-callback-err
          .end(function (err, res) {
            validation.checkError(res, {
              status: 415,
              id: ErrorIds.UnsupportedContentType
            }, done);
          });
      });
    });

    describe('[SY05] when we log into a temporary log file', function () {
      let logFilePath = '';

      beforeEach(function (done) {
        async.series([
          ensureLogFileIsEmpty,
          generateLogFile,
          instanciateServerWithLogs
        ], done);
      });

      function ensureLogFileIsEmpty (stepDone) {
        if (logFilePath.length <= 0) return stepDone();
        fs.truncate(logFilePath, function (err) {
          if (err && err.code === 'ENOENT') {
            return stepDone();
          } // ignore error if file doesn't exist
          stepDone(err);
        });
      }

      function generateLogFile (stepDone) {
        logFilePath = os.tmpdir() + '/password-logs.log';
        stepDone();
      }

      function instanciateServerWithLogs (stepDone) {
        const settings = structuredClone(helpers.dependencies.settings);
        settings.logs = {
          file: {
            active: true,
            path: logFilePath,
            level: 'debug',
            maxsize: 500000,
            maxFiles: 50,
            json: false,
            // One file at this exact path: with rotation (the default) the
            // log goes to a dated file and this test would read whatever
            // another test file left at the path.
            rotation: {
              isActive: false
            }
          }
        };
        server.ensureStarted(settings, stepDone);
      }

      after(server.ensureStarted.bind(server, helpers.dependencies.settings));

      // cf. GH issue #64
      it('[Y69B] must replace the passwordHash in the logs by (hidden) when the authentication is invalid', function (done) {
        const newUserDataExpected = structuredClone(newUserData);
        async.series([
          function failCreateUser (stepDone) {
            request.post(path()).set('authorization', 'bad-key').send(newUserDataExpected)
              // eslint-disable-next-line n/handle-callback-err
              .end(function (err, res) {
                validation.checkError(res, {
                  status: 404,
                  id: ErrorIds.UnknownResource
                }, stepDone);
              });
          },
          verifyHiddenPasswordHashInLogs
        ], done);
      });

      // cf. GH issue #64 too
      it('[MEJ9] must replace the passwordHash in the logs by (hidden) when the payload is invalid (here parameters)', function (done) {
        const newUserDataExpected = structuredClone(newUserData);
        async.series([
          function failCreateUser (stepDone) {
            // eslint-disable-next-line n/handle-callback-err
            post(_.extend({ invalidParam: 'yolo' }, newUserDataExpected), function (err, res) {
              validation.checkError(res, {
                status: 400,
                id: ErrorIds.InvalidParametersFormat
              }, stepDone);
            });
          },
          verifyHiddenPasswordHashInLogs
        ], done);
      });

      it('[CO6H] must not mention the passwordHash in the logs when none is provided', function (done) {
        const newUserDataExpected = structuredClone(newUserData);
        async.series([
          function failCreateUser (stepDone) {
            const dataWithNoPasswordHash = structuredClone(newUserDataExpected);
            delete dataWithNoPasswordHash.passwordHash;

            // eslint-disable-next-line n/handle-callback-err
            post(dataWithNoPasswordHash, function (err, res) {
              validation.checkError(res, {
                status: 400,
                id: ErrorIds.InvalidParametersFormat
              }, stepDone);
            });
          },
          verifyNoPasswordHashFieldInLogs
        ], done);
      });

      function verifyHiddenPasswordHashInLogs (callback) {
        const newUserDataExpected = structuredClone(newUserData);
        fs.readFile(logFilePath, 'utf8', function (err, data) {
          if (err) {
            return callback(err);
          }
          assert.strictEqual(data.indexOf(newUserDataExpected.passwordHash), -1);
          // Every logged passwordHash value is a mask: `(hidden password)` for a
          // logged object, `passwordHash=(hidden)` for a body logged as text
          // (boiler's two masking paths). The word alone (a field name in a
          // message) is not a value.
          const unmasked = data.split('\n').filter((line) => /passwordHash['"]?\s*[:=]\s*(?!['"]?\(hidden)/.test(line));
          assert.deepStrictEqual(unmasked, [], 'passwordHash logged with an unmasked value');
          callback();
        });
      }

      function verifyNoPasswordHashFieldInLogs (callback) {
        fs.readFile(logFilePath, 'utf8', function (err, data) {
          if (err) {
            return callback(err);
          }
          assert.strictEqual(data.indexOf('passwordHash='), -1);
          callback();
        });
      }
    });
  });

  describe('[SY06] GET /user-info/{username}', function () {
    const user = structuredClone(testData.users[0]);
    function path (username) {
      return basePath() + '/user-info/' + username;
    }

    before(server.ensureStarted.bind(server, helpers.dependencies.settings));

    it('[9C1A] trackingFunctions must return user information (including time of last account use)', function (done) {
      let originalInfo,
        expectedTime;
      async.series([
        function getInitialInfo (stepDone) {
          request.get(path(user.username))
            .set('authorization', helpers.dependencies.settings.auth.adminAccessKey)
            .end(function (err, res) {
              assert.ok(err == null);
              validation.check(res, {
                status: 200,
                schema: methodsSchema.getUserInfo.result
              });
              originalInfo = res.body.userInfo;
              stepDone();
            });
        },
        function makeUserRequest1 (stepDone) {
          request.get(new URL('/' + user.username + '/events', server.url).toString())
            .set('authorization', testData.accesses[4].token)
            .end(function (err) {
              stepDone(err);
            });
        },
        function makeUserRequest2 (stepDone) {
          request.get(new URL('/' + user.username + '/events', server.url).toString())
            .set('authorization', testData.accesses[1].token)
            .end(function (err) {
              expectedTime = timestamp.now();
              stepDone(err);
            });
        },
        function getUpdatedInfo (stepDone) {
          // Access usage stats are written after the call has answered: re-read
          // until both calls are counted.
          pollUntil(
            () => request.get(path(user.username))
              .set('authorization', helpers.dependencies.settings.auth.adminAccessKey),
            (res) => res.body.userInfo.callsTotal >= originalInfo.callsTotal + 2
          ).then(function (res) {
            const info = res.body.userInfo;

            assert.ok(Math.abs(info.lastAccess - expectedTime) <= 2);

            assert.strictEqual(info.callsTotal, originalInfo.callsTotal + 2, 'calls total');
            assert.strictEqual(info.callsDetail['events:get'], originalInfo.callsDetail['events:get'] + 2, 'calls detail');

            const accessKey1 = testData.accesses[4].name; // app access
            const accessKey2 = 'shared'; // shared access

            assert.strictEqual(info.callsPerAccess[accessKey1], originalInfo.callsPerAccess[accessKey1] + 1, 'calls per access (personal)');
            assert.strictEqual(info.callsPerAccess[accessKey2], originalInfo.callsPerAccess[accessKey2] + 1, 'calls per access (shared)');
          }).then(() => stepDone(), stepDone);
        }
      ], done);
    });

    it('[SY6S] a stored counter of a method no longer registered is counted, never null', async function () {
      const { getStorageLayer } = require('storage');
      const accesses = (await getStorageLayer()).accesses;
      await new Promise((resolve, reject) => accesses.updateOne(user, { id: testData.accesses[4].id },
        { $inc: { 'calls.retired:method': 3 } }, (err) => (err ? reject(err) : resolve())));
      const res = await request.get(path(user.username))
        .set('authorization', helpers.dependencies.settings.auth.adminAccessKey);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const detail = res.body.userInfo.callsDetail;
      assert.ok(detail['retired:method'] >= 3, 'retired counter: ' + detail['retired:method']);
      for (const [k, v] of Object.entries(detail)) assert.ok(Number.isFinite(v), k + ': ' + v);
    });

    it('[FNJ5] must return a correct 404 error when authentication is invalid', function (done) {
      // eslint-disable-next-line n/handle-callback-err
      request.get(path(user.username)).set('authorization', 'bad-key').end(function (err, res) {
        validation.checkError(res, {
          status: 404,
          id: ErrorIds.UnknownResource
        }, done);
      });
    });
  });

  describe('[SYAX] GET /system/accesses/{accessId}', function () {
    let platform, aid, usernameToken;
    const adminKey = () => helpers.dependencies.settings.auth.adminAccessKey;

    before(async function () {
      await server.ensureStartedAsync(helpers.dependencies.settings);
      platform = await getPlatform();
      aid = 'sysacc' + cuid();
      usernameToken = platform.hashFor('username', 'someuser');
      // Seed one index row directly; the population hooks are covered in
      // access-index.test.js, so this isolates the read endpoint.
      await accessIndex.putAccessIndex(platform, 'someuser', { id: aid, type: 'app', expires: null, created: 1700000000, modified: 1700000100 });
    });
    after(async function () {
      if (platform != null) await platform.deletePlatformKv('access-index/' + aid);
    });

    it('[SYX1] resolves a bare accessId to its owning user + metadata (hashed token, no secret)', async function () {
      const res = await helpers.request(server.url).get('/system/accesses/' + aid).set('authorization', adminKey());
      assert.strictEqual(res.status, 200);
      const idx = res.body.accessIndex;
      assert.ok(idx != null);
      assert.strictEqual(idx.accessId, aid);
      assert.strictEqual(idx.type, 'app');
      assert.strictEqual(idx.usernameToken, usernameToken);
      assert.ok(!('token' in idx));
    });

    it('[SYX2] normalizes a composite <base>:<serial> id to its base', async function () {
      const res = await helpers.request(server.url).get('/system/accesses/' + aid + ':1').set('authorization', adminKey());
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.accessIndex.accessId, aid);
    });

    it('[SYX3] returns 404 for an unknown accessId', async function () {
      const res = await helpers.request(server.url).get('/system/accesses/nope' + cuid()).set('authorization', adminKey());
      assert.strictEqual(res.status, 404);
    });

    it('[SYX4] rejects a bad admin key with 404', async function () {
      const res = await helpers.request(server.url).get('/system/accesses/' + aid).set('authorization', 'bad-key');
      assert.strictEqual(res.status, 404);
    });
  });
});
