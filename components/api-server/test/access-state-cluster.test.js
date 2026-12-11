/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
/* global initTests */

/**
 * Cross-worker accessState regression test.
 *
 * Spawns two child workers and asserts that an access-request state created
 * on worker 0 is readable on worker 1. When each worker held its own
 * `new Map()` this round-trip failed, a real production bug (GH #67). The
 * state now lives in the core-local `cluster_kv`, served to the children by
 * the master handler the fixture runs in this process.
 */

const path = require('node:path');
const assert = require('node:assert/strict');

const { spawnWorkers } = require('test-helpers/src/clusterFixture.ts');

const WORKER_SCRIPT = path.join(__dirname, 'clusterWorkers', 'accessStateWorker.js');

describe('[XS12] accessState cross-worker (cluster regression)', function () {
  this.timeout(60_000);

  let cluster;

  before(async function () {
    await initTests();
    cluster = await spawnWorkers({ count: 2, workerScript: WORKER_SCRIPT, kvMaster: true });
  });

  after(async function () {
    // Stopping the cluster also stops the master handler and drops its store.
    if (cluster) await cluster.stop();
  });

  it('[XS12A] POST on worker 0 + GET on worker 1 returns the same state', async function () {
    const params = {
      requestingAppId: 'cross-worker-test',
      requestedPermissions: [{ streamId: 'diary', level: 'read' }],
      languageCode: 'en'
    };
    const created = await cluster.request(0, 'buildAndPersist', { params });
    assert.equal(created.state.status, 'NEED_SIGNIN');
    assert.equal(created.state.requestingAppId, 'cross-worker-test');

    const got = await cluster.request(1, 'get', { key: created.key });
    assert.ok(got, 'worker 1 must read the state created by worker 0');
    assert.equal(got.key, created.key);
    assert.equal(got.requestingAppId, 'cross-worker-test');
  });

  it('[XS12B] update on worker 1 is visible on worker 0', async function () {
    const params = {
      requestingAppId: 'update-test',
      requestedPermissions: [{ streamId: 'diary', level: 'read' }]
    };
    const created = await cluster.request(0, 'buildAndPersist', { params });

    const updated = await cluster.request(1, 'update', {
      key: created.key,
      update: { status: 'ACCEPTED', token: 'tok-123', username: 'alice' }
    });
    assert.equal(updated.status, 'ACCEPTED');
    assert.equal(updated.code, 200);

    const refetched = await cluster.request(0, 'get', { key: created.key });
    assert.equal(refetched.status, 'ACCEPTED');
    assert.equal(refetched.token, 'tok-123');
  });

  it('[XS12D] a poll challenge stored on worker 0 is verified on worker 1', async function () {
    const crypto = require('node:crypto');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const pollChallenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
    const created = await cluster.request(0, 'buildAndPersist', {
      params: { requestingAppId: 'proof-test', requestedPermissions: [{ streamId: 'diary', level: 'read' }], pollChallenge }
    });
    assert.equal(created.state.pollChallenge, pollChallenge);
    assert.equal(await cluster.request(1, 'verifiesPollChallenge', { key: created.key, verifier }), true);
    const other = crypto.randomBytes(32).toString('base64url');
    assert.equal(await cluster.request(1, 'verifiesPollChallenge', { key: created.key, verifier: other }), false);
  });

  it('[XS12E] a claim made on worker 1 is enforced on worker 0', async function () {
    const crypto = require('node:crypto');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
    const created = await cluster.request(0, 'buildAndPersist', {
      params: { requestingAppId: 'claim-test', requestedPermissions: [{ streamId: 'diary', level: 'read' }] }
    });
    const claimed = await cluster.request(1, 'claim', { key: created.key, challenge });
    assert.equal(claimed.kind, 'claimed');
    const other = crypto.randomBytes(32).toString('base64url');
    const otherChallenge = crypto.createHash('sha256').update(other, 'ascii').digest('base64url');
    assert.equal((await cluster.request(0, 'claim', { key: created.key, challenge: otherChallenge })).kind, 'other');
    assert.equal(await cluster.request(0, 'verifiesDecideChallenge', { key: created.key, verifier }), true);
    assert.equal(await cluster.request(0, 'verifiesDecideChallenge', { key: created.key, verifier: other }), false);
    const unproved = await cluster.request(0, 'update', {
      key: created.key, update: { status: 'REFUSED' }, opts: { expectDecideChallenge: null }
    });
    assert.deepEqual(unproved, { rejection: 'claimed' });
    const proved = await cluster.request(0, 'update', {
      key: created.key, update: { status: 'REFUSED' }, opts: { expectDecideChallenge: challenge }
    });
    assert.equal(proved.status, 'REFUSED');
  });

  it('[XS12C] remove on worker 0 makes the state unreadable on worker 1', async function () {
    const created = await cluster.request(0, 'buildAndPersist', {
      params: { requestingAppId: 'rm-test', requestedPermissions: [{ streamId: 'diary', level: 'read' }] }
    });
    await cluster.request(0, 'remove', { key: created.key });
    const got = await cluster.request(1, 'get', { key: created.key });
    assert.equal(got, null);
  });
});
