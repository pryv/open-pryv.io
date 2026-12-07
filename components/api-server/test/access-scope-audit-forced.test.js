/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const storage = require('storage');
const { fromCallback } = require('utils');
const { childStorageEngineEnv } = require('test-helpers');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');

/**
 * [SCFB] bin/access-scope-audit.js lists a shared access created by an app
 * access holding forced streams (v1-migrated) that lacks them, i.e. created
 * before forced streams were handed down; one created now carries them and
 * is not listed. Nothing is written.
 */
describe('[SCFB] bin/access-scope-audit.js: children lacking their creator\'s forced streams', function () {
  this.timeout(60_000);
  let fixtures, fixtureUser, username, user, accessStorage, appId, appToken;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = 'scfb' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
    user = { id: username, username };
    accessStorage = (await storage.getStorageLayer()).accesses;
    fixtureUser = await fixtures.user(username, {});
    const u = fixtureUser;
    const personalToken = cuid();
    await u.access({ type: 'personal', token: personalToken });
    await u.session(personalToken);
    await u.stream({ id: 'scfb-a', name: 'A' });
    await u.stream({ id: 'scfb-forced', name: 'forced' });
    appId = cuid();
    appToken = cuid();
    await u.access({
      id: appId,
      token: appToken,
      name: 'app ' + appId,
      type: 'app',
      permissions: [
        { streamId: 'scfb-a', level: 'read' },
        { streamId: 'scfb-forced', level: 'read' },
        { feature: 'forcedStreams', streams: ['scfb-forced'] }
      ]
    });
  });

  after(async function () {
    await fixtures.clean();
  });

  it('[SCFB1] lists the child planted without the forced streams, not the one created now, and writes nothing', async function () {
    const plantedId = cuid();
    const plantedToken = cuid();
    // as a child created before forced streams were handed down
    await fixtureUser.access({
      id: plantedId,
      token: plantedToken,
      name: 'planted ' + plantedId,
      type: 'shared',
      permissions: [{ streamId: 'scfb-a', level: 'read' }],
      createdBy: appId,
      modifiedBy: appId
    });
    const res = await coreRequest.post('/' + username + '/accesses').set('Authorization', appToken)
      .send({ type: 'shared', name: 'scfb child', permissions: [{ streamId: 'scfb-a', level: 'read' }] });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const okChild = res.body.access;
    const before = await fromCallback((cb) => accessStorage.findOne(user, { id: plantedId }, null, cb));

    const out = execFileSync(process.execPath, ['bin/access-scope-audit.js', '--user', username], {
      cwd: repoRoot,
      env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test', ...childStorageEngineEnv() },
      encoding: 'utf8'
    });
    assert.match(out, /lacking forced streams {6}1/);
    assert.ok(out.includes('access ' + plantedId + ' (shared, created by ' + appId + '): lacks its creator\'s forced streams scfb-forced'), out);
    assert.ok(!out.includes(okChild.id), 'the child created now carries them: ' + out);
    assert.ok(!out.includes(plantedToken) && !out.includes(appToken), 'tokens are never printed');
    const after = await fromCallback((cb) => accessStorage.findOne(user, { id: plantedId }, null, cb));
    assert.deepStrictEqual(after, before);
  });
});
