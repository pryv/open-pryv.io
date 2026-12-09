/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const path = require('node:path');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const cuid = require('cuid');
const { produceStorageConnection } = require('./test-helpers');
const { databaseFixture, childStorageEngineEnv } = require('test-helpers');
const storage = require('storage');
const { fromCallback } = require('utils');
const { getPlatform } = require('platform');
const oauthStorage = require('oauth2/src/storage.ts');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../');

/**
 * [HASR] bin/hfs-author-scrub.js --revoke deletes an access the way
 * `accesses.delete` does: an OAuth session whose token was left in a series
 * event's `modifiedBy` also loses its refresh chain, so its refresh token
 * cannot mint a new access after the revocation.
 */
describe('[HASR] hfs-author-scrub --revoke: OAuth session', function () {
  this.timeout(120_000);
  let pryv, storageLayer, platformDB, coreId;
  let userId, sessionId, sessionToken, refreshToken;

  before(async function () {
    const database = await produceStorageConnection();
    pryv = databaseFixture(database);
    storageLayer = await storage.getStorageLayer();
    platformDB = require('storages').platformDB;
    coreId = (await getPlatform()).coreId;
    userId = cuid();
    const streamId = cuid();
    sessionId = cuid();
    sessionToken = cuid();
    refreshToken = cuid();
    const user = await pryv.user(userId, {});
    await user.stream({ id: streamId });
    await user.access({
      id: sessionId,
      token: sessionToken,
      type: 'app',
      name: 'oauth session ' + sessionId,
      permissions: [{ streamId, level: 'contribute' }],
      clientData: { oauth: { dataGrantId: cuid() } }
    });
    await user.event({ id: cuid(), type: 'series:mass/kg', streamIds: [streamId], modifiedBy: sessionToken });
    const now = Date.now();
    const expiresAt = now + 3_600_000;
    await oauthStorage.setRefresh(platformDB, coreId, refreshToken, {
      clientId: 'hasr-client',
      userId,
      scope: [],
      issuedAt: now,
      lastUsedAt: now,
      expiresAt,
      absoluteExpiresAt: expiresAt,
      accessId: sessionId
    });
    await oauthStorage.setSessionIndex(platformDB, sessionToken, {
      userId,
      accessId: sessionId,
      clientId: 'hasr-client',
      coreId,
      expiresAt,
      refreshTokenHash: oauthStorage.hashSecret(refreshToken)
    });
  });

  after(async function () {
    await oauthStorage.deleteRefresh(platformDB, coreId, refreshToken);
    await pryv.clean();
  });

  it('[HASR1] the session is deleted and its refresh token ended', async function () {
    const out = execFileSync(process.execPath, ['bin/hfs-author-scrub.js', '--user', userId, '--revoke'], {
      cwd: repoRoot,
      env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test', ...childStorageEngineEnv() },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    assert.match(out, /accesses revoked\s+1/);
    const live = await fromCallback((cb) => storageLayer.accesses.find({ id: userId }, {}, null, cb));
    assert.ok(!live.some((a) => a.id === sessionId), 'the session access is deleted');
    assert.strictEqual(await oauthStorage.getRefresh(platformDB, coreId, refreshToken), null, 'the refresh token is gone');
    assert.strictEqual((await oauthStorage.getRefreshConsumed(platformDB, coreId, refreshToken))?.revoked, true,
      'a replay of it is refused as ended, not taken for theft');
    assert.strictEqual(await oauthStorage.getSessionIndex(platformDB, sessionToken), null, 'the session index row is gone');
  });

  it('[HASR2] the revocation is recorded in the account\'s audit trail', async function () {
    const db = await require('storages').auditStorage.forUser(userId);
    const records = (await db.getEvents({ query: [] }))
      .filter((e) => e.content?.action === 'accesses.deleted')
      .map((e) => ({ source: e.content.source.name, ...e.content.record }));
    const mine = records.filter((r) => r.accessId === sessionId);
    assert.strictEqual(mine.length, 1, JSON.stringify(records));
    assert.strictEqual(mine[0].source, 'operator-cli');
    assert.strictEqual(mine[0].cause, 'credential-exposed');
    assert.strictEqual(mine[0].kind, 'oauth-session');
  });
});
