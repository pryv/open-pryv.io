/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const timestamp = require('unix-timestamp');
const awaiting = require('awaiting');
const sinon = require('sinon');

const Webhook = require('../../../src/webhooks/Webhook.ts').default;
const WebhooksRepository = require('business/src/webhooks/repository.ts').default;
const { createId: cuid } = require('@paralleldrive/cuid2');

const HttpServer = require('./support/httpServer').default;
// Keep PORT in sync with httpServer.js's worker-relative shift.
const PORT = 6123 + parseInt(process.env.MOCHA_WORKER_ID || '0', 10) * 10;

// const whStorage = require('test-helpers').dependencies.storage.user.webhooks;
const storage = require('test-helpers').dependencies.storage.user.webhooks;
const userStorage = require('test-helpers').dependencies.storage.user.events;

const { getAPIVersion } = require('middleware/src/project_version.ts');

describe('[WHBK] Webhook', () => {
  const MADE_UP_IDS = ['doesnotmatter', 'wxb-user', 'wcad-fire-user', 'whsg-user', 'pcwh-user', 'wrsz-user'];
  // The accounts these tests make up are indexed while they run: the
  // database refuses rows of an id its users index lacks.
  before(async () => {
    const index = await require('storage').getUsersLocalIndex();
    for (const id of MADE_UP_IDS) {
      if (await index.getUsername(id) == null) await index.addUser(id, id);
    }
  });

  // Deleting a webhook leaves a tombstone row: remove every row of the
  // accounts these tests make up, then their index entries (the integrity
  // check of the next suites reports rows of an id the index does not know).
  after(async () => {
    for (const id of MADE_UP_IDS) {
      await new Promise((resolve, reject) => storage.removeAll({ id, username: id }, (err) => err ? reject(err) : resolve()));
    }
    const index = await require('storage').getUsersLocalIndex();
    for (const id of MADE_UP_IDS) await index.deleteById(id);
  });

  describe('[WB01] send()', () => {
    const repository = new WebhooksRepository(storage, userStorage);
    let notificationsServer;
    let postPath = '/notifications';
    let url = 'http://127.0.0.1:' + PORT + postPath;
    const user = {
      id: 'doesnotmatter',
      username: 'doesnotmatter'
    };

    after(async () => {
      await repository.deleteForUser(user);
    });

    describe('[WB02] when sending to an existing endpoint', () => {
      describe('[WB03] when the endpoint answers ASAP', () => {
        before(async () => {
          notificationsServer = new HttpServer(postPath, 200);
          await notificationsServer.listen();
        });

        let apiVersion;
        before(async () => {
          apiVersion = await getAPIVersion();
        });

        after(() => {
          notificationsServer.close();
        });

        let webhook, runs, message, requestTimestamp, storedWebhook, serial;

        before(async () => {
          serial = '20190820';
          message = 'hi';
          webhook = new Webhook({
            accessId: 'doesntmatter',
            url,
            webhooksRepository: repository,
            user
          });
          webhook.setApiVersion(apiVersion);
          webhook.setSerial(serial);
          await webhook.save();
          requestTimestamp = timestamp.now();
          await webhook.send(message);
          runs = webhook.runs;
          storedWebhook = await repository.getById(user, webhook.id);
        });

        it('[Q7B2] should send it', () => {
          assert.strictEqual(notificationsServer.getMessages()[0], message, 'Webhook sent wrong message.');
        });
        it('[FICW] should add a log to runs', () => {
          assert.strictEqual(runs.length, 1);
          assert.strictEqual(storedWebhook.runs.length, 1);
        });
        it('[2VRK] should add the correct status to the last run', () => {
          assert.strictEqual(runs[0].status, 200);
          assert.strictEqual(storedWebhook.runs[0].status, 200);
        });
        it('[AOCP] should add the correct timestamp to the last run', () => {
          assert.ok(Math.abs(runs[0].timestamp - requestTimestamp) <= 0.5, 'Timestamp is unsynced.');
          assert.ok(Math.abs(storedWebhook.runs[0].timestamp - requestTimestamp) <= 0.5, 'Timestamp is unsynced.');
        });
        it('[2M6F] should increment runCount', () => {
          assert.strictEqual(webhook.runCount, 1);
          assert.strictEqual(storedWebhook.runCount, 1);
        });
        it('[S1CY] should not increment failCount', () => {
          assert.strictEqual(webhook.failCount, 0);
          assert.strictEqual(storedWebhook.failCount, 0);
        });
        it('[22X1] should send the meta', () => {
          const meta = notificationsServer.getMetas()[0];
          assert.strictEqual(meta.apiVersion, apiVersion);
          assert.strictEqual(meta.serial, serial);
          assert.ok(Math.abs(meta.serverTime - requestTimestamp) <= 0.5);
        });
      });

      describe('[WB04] when the endpoint answers with a long delay', () => {
        postPath = '/delayed';
        url = makeUrl(postPath);
        const minIntervalMs = 50;
        const intraCallsIntervalMs = 100;
        const delay = 500;
        const firstMessage = 'hi1';
        const secondMessage = 'hi2';

        before(async () => {
          notificationsServer = new HttpServer(postPath, 200);
          await notificationsServer.listen();
          notificationsServer.setResponseDelay(delay);
        });

        after(() => {
          notificationsServer.close();
        });

        let webhook;

        before(async () => {
          webhook = new Webhook({
            accessId: 'doesntmatter',
            url,
            minIntervalMs,
            webhooksRepository: repository,
            user
          });
          setTimeout(() => {
            return webhook.send(secondMessage);
          }, intraCallsIntervalMs);
          webhook.send(firstMessage);
          await awaiting.event(notificationsServer, 'received');
          notificationsServer.setResponseDelay(null);
          await awaiting.event(notificationsServer, 'responding');
          await awaiting.event(notificationsServer, 'responding');
        });

        it('[SRDL] should send the second message after the first', async () => {
          const receivedMessages = notificationsServer.getMessages();
          assert.strictEqual(receivedMessages.length, 2);
          assert.strictEqual(receivedMessages[0], firstMessage);
          assert.strictEqual(receivedMessages[1], secondMessage);
        });
      });
    });

    describe('[WB05] when sending to an unexistant endpoint', () => {
      let webhook, requestTimestamp, storedWebhook;

      before(async () => {
        webhook = new Webhook({
          accessId: 'doesnmatter',
          url: 'unexistant',
          webhooksRepository: repository,
          user
        });
        await webhook.save();
        requestTimestamp = timestamp.now();
        await webhook.send('doesntmatter');
        storedWebhook = await repository.getById(user, webhook.id);
      });

      after(() => {
        webhook.stop();
      });

      it('[6UJH] should add a log to runs', () => {
        assert.strictEqual(webhook.runs.length, 1);
        assert.strictEqual(storedWebhook.runs.length, 1);
      });
      it('[VKUA] should add the no status to the last run', () => {
        assert.strictEqual(webhook.runs[0].status, 0);
        assert.strictEqual(storedWebhook.runs[0].status, 0);
      });
      it('[40UZ] should add the correct timestamp to the last run', () => {
        assert.ok(Math.abs(webhook.runs[0].timestamp - requestTimestamp) <= 0.5, 'Timestamp is unsynced.');
        assert.ok(Math.abs(storedWebhook.runs[0].timestamp - requestTimestamp) <= 0.5, 'Timestamp is unsynced.');
      });
      it('[UE17] should increment runCount', () => {
        assert.strictEqual(webhook.runCount, 1, 'runCount should be 1');
        assert.strictEqual(storedWebhook.runCount, 1, 'runCount should be 1');
      });
      it('[UJ2Y] should increment failCount', () => {
        assert.strictEqual(webhook.failCount, 1, 'failCount should be 1');
        assert.strictEqual(storedWebhook.failCount, 1, 'failCount should be 1');
      });
      it('[V5NH] should increment currentRetries', () => {
        assert.strictEqual(webhook.currentRetries, 1, 'in memory currentRetries should be 1');
        assert.strictEqual(storedWebhook.currentRetries, 1, 'stored currentRetries should be 1');
      });
    });

    describe('[WB06] when scheduling for a retry', () => {
      describe('[WB07] when the notifications service is down', () => {
        before(async () => {
          postPath = '/notifs2222';
          url = 'http://127.0.0.1:' + PORT + postPath;
          notificationsServer = new HttpServer(postPath, 503);
          await notificationsServer.listen();
        });

        after(() => {
          webhook.stop();
          notificationsServer.close();
        });

        let webhook, run, storedRun, requestTimestamp, storedWebhook;
        let lastRunAfterSend, retriesAfterSend, retryArmed, retryReceived;
        const firstMessage = 'hello';

        before(async () => {
          webhook = new Webhook({
            accessId: 'doesntmatter',
            url,
            // The stored read below runs while the retry is armed: the interval
            // must outlast it, or the retry's save lands first.
            minIntervalMs: 1000,
            webhooksRepository: repository,
            user
          });
          await webhook.save();
          requestTimestamp = timestamp.now();
          await webhook.send(firstMessage);
          // send() resolves right after arming the retry timer, and the retry
          // rewrites the webhook's in-memory state. Until the next await nothing
          // can fire: capture the post-failure state, make the retry succeed and
          // start listening for it here, so a stalled runner cannot let the
          // retry run first.
          run = webhook.runs[0];
          lastRunAfterSend = webhook.lastRun;
          retriesAfterSend = webhook.currentRetries;
          retryArmed = webhook.timeout != null;
          notificationsServer.setResponseStatus(201);
          retryReceived = awaiting.event(notificationsServer, 'received');
          storedWebhook = await repository.getById(user, webhook.id);
          storedRun = storedWebhook.runs[0];
        });

        it('[E5VQ] should save the run', () => {
          assert.strictEqual(run.status, 503);
          assert.ok(Math.abs(run.timestamp - requestTimestamp) <= 0.1);
          assert.deepEqual(run, lastRunAfterSend);
          assert.strictEqual(storedRun.status, 503);
          assert.ok(Math.abs(storedRun.timestamp - requestTimestamp) <= 0.1);
          assert.deepEqual(storedRun, storedWebhook.lastRun);
        });
        it('[XP7G] should increment currentRetries', () => {
          assert.strictEqual(retriesAfterSend, 1);
          assert.strictEqual(storedWebhook.currentRetries, 1);
        });
        it('[9AL1] should schedule for a retry', () => {
          assert.ok(retryArmed);
        });
        it('[OHLY] should send scheduled messages after an interval', async () => {
          await retryReceived;
          assert.strictEqual(notificationsServer.isMessageReceived(), true);
          // firstMessage is received the first time although it returns a 503.
          assert.deepEqual(notificationsServer.getMessages(),
            [firstMessage, firstMessage]);
        });
        it('[1VIT] should reset error tracking properties', async () => {
          // 'received' fires when the retry request arrives; the webhook resets and
          // saves its state only once the response is back. Wait for that save.
          const deadline = Date.now() + 1500;
          do {
            storedWebhook = await repository.getById(user, webhook.id);
            if (storedWebhook.lastRun?.status === 201) break;
            await awaiting.delay(20);
          } while (Date.now() < deadline);
          assert.strictEqual(storedWebhook.lastRun?.status, 201, 'reset was not persisted within 1500 ms');
          assert.ok(webhook.timeout == null);
          assert.strictEqual(webhook.currentRetries, 0);
          assert.strictEqual(webhook.messageBuffer.size, 0);
          assert.strictEqual(storedWebhook.currentRetries, 0, 'stored currentRetries should be 0');
        });
      });
    });

    describe('[WB08] when throttling frequent calls', () => {
      // Whether a send is too soon is decided on the clock (`Date`): on the
      // real one, a store slow enough to take the interval between the first
      // run and the next sends (a loaded runner) let them through, and the
      // retry timer could fire before the assertions below. The clock is
      // stopped from before the first send until [OZGP] moves it past the
      // interval: every later send is too soon, and the retry timer (a real
      // one) only re-arms itself until then.
      const minIntervalMs = 100;
      let clock;

      // Its own hook, run whatever the other hooks do: a fake clock left in
      // place would reach every later suite of the process.
      after(() => {
        clock?.restore();
        clock = null;
      });

      before(async () => {
        postPath = '/notifs3';
        url = 'http://127.0.0.1:' + PORT + postPath;
        notificationsServer = new HttpServer(postPath, 200);
        await notificationsServer.listen();
      });

      after(() => {
        webhook?.stop();
        notificationsServer.close();
      });

      let webhook, runs, storedWebhook;

      const firstMessage = 'hello';
      const secondMessage = 'hello2';
      const thirdMessage = 'hello3';

      before(async () => {
        clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        webhook = new Webhook({
          accessId: 'doesntmatter',
          url,
          minIntervalMs,
          webhooksRepository: repository,
          user
        });
        await webhook.save();
        await webhook.send(firstMessage);
        await webhook.send(firstMessage);
        await webhook.send(secondMessage);
        await webhook.send(thirdMessage);
        runs = webhook.runs;
        storedWebhook = await repository.getById(user, webhook.id);
      });

      it('[73TG] should only send the message once', () => {
        assert.strictEqual(notificationsServer.getMessageCount(), 1, 'server should receive the message once');
        assert.strictEqual(runs.length, 1, 'Webhook should have 1 run');
        assert.strictEqual(storedWebhook.runs.length, 1, 'Webhook should have 1 run');
        assert.deepEqual(notificationsServer.getMessages(), [firstMessage]);
      });
      it('[WPMH] should accumulate messages', () => {
        assert.deepEqual(webhook.getMessageBuffer(),
          [firstMessage, secondMessage, thirdMessage]);
      });
      it('[YLWK] should schedule for a retry after minInterval', () => {
        assert.ok(webhook.timeout);
      });
      it('[OZGP] should send scheduled messages after an interval', async () => {
        notificationsServer.resetMessageReceived();
        const received = awaiting.event(notificationsServer, 'received');
        // The interval is over: the next run of the retry timer sends.
        clock.tick(minIntervalMs + 1000);
        await received;
        assert.strictEqual(notificationsServer.isMessageReceived(), true);
        assert.deepEqual(notificationsServer.getMessages(),
          [firstMessage, firstMessage, secondMessage, thirdMessage]);
      });
      it('[86OP] should remove the timeout afterwards', () => {
        assert.ok(webhook.timeout == null);
      });
    });

    describe('[WB09] when the webhook becomes inactive after failures', () => {
      let webhook, storedWebhook;
      before(async () => {
        postPath = '/notifs5';
        url = 'http://127.0.0.1:' + PORT + postPath;
        notificationsServer = new HttpServer(postPath, 400);
        await notificationsServer.listen();
      });

      after(async () => {
        webhook.stop();
        notificationsServer.close();
      });

      before(async () => {
        webhook = new Webhook({
          accessId: 'doesntmatter',
          url,
          minIntervalMs: 10,
          webhooksRepository: repository,
          user
        });
        await webhook.save();
        await webhook.send('hello');
      });

      it('[768L] should run 5 times', async () => {
        await awaiting.event(notificationsServer, 'received');
        await awaiting.event(notificationsServer, 'received');
        await awaiting.event(notificationsServer, 'received');
        await awaiting.event(notificationsServer, 'received');
        await awaiting.event(notificationsServer, 'received');
      });
      it('[PX10] should update the state to inactive', () => {
        assert.strictEqual(webhook.state, 'inactive');
      });
      it('[BLNP] should update the stored version', async () => {
        // [PX10] passes the moment the webhook flips `state = 'inactive'`
        // in memory (Webhook.ts:136 — before the surrounding `await
        // makeUpdate(...)` resolves). The storage UPDATE that mirrors
        // that flip is in-flight at that point, so a naive
        // `repository.getById()` here races against the persisted row
        // catching up. Poll with a short deadline rather than asserting
        // on the first read — masks no real bug (the data does land,
        // typically in <100ms) and removes a pure-timing flake.
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          storedWebhook = await repository.getById(user, webhook.id);
          if (storedWebhook && storedWebhook.state === 'inactive') break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.strictEqual(storedWebhook.state, 'inactive');
      });
      it('[ODNM] should not run anymore', async () => {
        const msgCount = notificationsServer.getMessageCount();
        const runCount = webhook.runCount;
        await webhook.send();
        assert.strictEqual(notificationsServer.getMessageCount(), msgCount);
        assert.strictEqual(webhook.runCount, runCount);
      });
    });

    describe('[WB10] when the runs array gets shifted', () => {
      const message = 'hello';
      let webhook;
      before(async () => {
        postPath = '/notifs4';
        url = 'http://127.0.0.1:' + PORT + postPath;
        notificationsServer = new HttpServer(postPath, 200);
        await notificationsServer.listen();
      });

      after(async () => {
        webhook.stop();
        notificationsServer.close();
      });

      before(async () => {
        webhook = new Webhook({
          accessId: 'doesntmatter',
          url,
          minIntervalMs: 10,
          webhooksRepository: repository,
          user,
          runsSize: 3
        });
        await webhook.save();

        await webhook.send(message);
        await webhook.send(message);
        await webhook.send(message);
        // The 2nd and 3rd sends come too soon and are throttled into one
        // scheduled run: let it land before taking the reference runs.
        await sleep(500);
        runs1 = structuredClone(webhook.runs);
      });

      let runs1, runs2, runs3;

      function sleep (ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
      }

      it('[FYOR] should rotate the runs', async () => {
        await webhook.send(message);
        await sleep(500);
        runs2 = structuredClone(webhook.runs);
        assert.deepEqual(runs2[2], runs1[1]);
        assert.deepEqual(runs2[1], runs1[0]);
        assert.deepEqual(runs2[0], webhook.lastRun);

        // should rotate the runs more'
        await webhook.send(message);
        await sleep(500);
        runs3 = webhook.runs;
        assert.deepEqual(runs3[1], runs2[0]);
        assert.deepEqual(runs3[2], runs2[1]);
        assert.deepEqual(runs3[0], webhook.lastRun);
      });
    });
  });

  // The boot message and every change notification go through send().
  describe('[WXB0] when the destination is refused', () => {
    const postPath = '/refused-destination';
    const user = { id: 'wxb-user', username: 'wxb-user' };
    let mockServer, restoreAllowList, webhook;

    before(async () => {
      restoreAllowList = require('test-helpers').injectTestConfigSnapshot({ webhooks: { allowedPrivateHosts: [] } });
      mockServer = new HttpServer(postPath, 200);
      await mockServer.listen();
    });

    after(async () => {
      if (restoreAllowList != null) restoreAllowList();
      if (webhook != null) webhook.stop();
      await mockServer.close();
    });

    it('[WXB1] is not called, each attempt is a failed run and the refusal is logged once', async () => {
      const repo = new WebhooksRepository(storage, userStorage);
      const warnings = [];
      webhook = new Webhook({
        accessId: cuid(),
        url: 'http://localhost:' + PORT + postPath,
        minIntervalMs: 10,
        webhooksRepository: repo,
        user
      });
      webhook.setLogger({ info () {}, warn (msg) { warnings.push(msg); } });
      await webhook.save();
      await webhook.send('hello');
      const deadline = Date.now() + 3000;
      while (webhook.failCount < 3 && Date.now() < deadline) await awaiting.delay(20);
      assert.ok(webhook.failCount >= 3, 'failCount ' + webhook.failCount);
      assert.strictEqual(webhook.runs[0].status, 0);
      assert.strictEqual(mockServer.getMessageCount(), 0);
      assert.strictEqual(warnings.length, 1, JSON.stringify(warnings));
      assert.ok(warnings[0].includes("'localhost'") && !warnings[0].includes(postPath), warnings[0]);
      webhook.stop();
      await repo.deleteOne(user, webhook.id);
    });
  });

  // `webhooks.runsSize` is a setting of the core, not stored with the webhook:
  // a webhook loaded from storage (as the webhooks service does at boot and on
  // each reload) takes the configured value.
  describe('[WRSZ] the runs kept by a webhook loaded from storage', () => {
    const user = { id: 'wrsz-user', username: 'wrsz-user' };
    const repo = new WebhooksRepository(storage, userStorage);
    let restoreConfig, stored;

    before(async () => {
      restoreConfig = require('test-helpers').injectTestConfigSnapshot({ webhooks: { runsSize: 3 } });
      // 5 runs kept under a larger runsSize than the one configured now
      const runs = [5, 4, 3, 2, 1].map((t) => ({ status: 200, timestamp: t }));
      stored = new Webhook({ accessId: cuid(), url: 'https://hooks.example.com/wrsz', webhooksRepository: repo, user, runs, runCount: 5, lastRun: runs[0] });
      await stored.save();
    });

    after(async () => {
      if (restoreConfig != null) restoreConfig();
      await repo.deleteForUser(user);
    });

    it('[WRSZ1] takes the configured runsSize', async () => {
      const loaded = await repo.getById(user, stored.id);
      assert.strictEqual(loaded.runsSize, 3);
      const listed = await repo.get(user, { id: stored.accessId, isPersonal: () => true });
      assert.deepEqual(listed.map((w) => w.runsSize), [3]);
    });

    it('[WRSZ2] keeps no more runs than the configured runsSize', async () => {
      const loaded = await repo.getById(user, stored.id);
      loaded.runCount++;
      loaded.addRun({ status: 200, timestamp: 6 });
      assert.deepEqual(loaded.runs.map((r) => r.timestamp), [6, 5, 4]);
    });
  });

  // A stored signing secret that does not open: the webhook reads without it,
  // and must never call unsigned, whatever its state becomes.
  describe('[PCWHU] a webhook whose stored secret does not open', () => {
    const postPath = '/unreadable-secret';
    const user = { id: 'pcwh-user', username: 'pcwh-user' };
    const repo = new WebhooksRepository(storage, userStorage);
    let receiver, loaded;

    /** Overwrite the stored secret as is (a damaged value). */
    async function rawWriteSecret (webhookId, value) {
      const sl = await require('storage').getStorageLayer();
      if (sl.engine === 'postgresql') {
        await require('storages').databasePG.query('UPDATE webhooks SET secret = $1 WHERE user_id = $2 AND id = $3', [value, user.id, webhookId]);
        return;
      }
      const { UserBaseStorageDb } = require('storages/engines/sqlite/src/userBaseStorage/UserBaseStorageDb.ts');
      const udb = await UserBaseStorageDb.forUser(user.id);
      const d = JSON.parse(udb.db.prepare('SELECT data FROM webhooks WHERE id = ?').get(webhookId).data);
      d.secret = value;
      udb.db.prepare('UPDATE webhooks SET data = ? WHERE id = ?').run(JSON.stringify(d), webhookId);
    }

    before(async () => {
      receiver = new HttpServer(postPath, 200);
      await receiver.listen();
      const { generateWebhookSecret } = require('../../../src/webhooks/destination.ts');
      const webhook = new Webhook({ accessId: cuid(), url: 'http://127.0.0.1:' + PORT + postPath, minIntervalMs: 10, webhooksRepository: repo, user, secret: generateWebhookSecret() });
      await webhook.save();
      // another account's sealed value: same key, does not open for this one
      const { createTokenProtection } = require('business/src/accesses/tokenProtection.ts');
      const tp = (await require('storage').getStorageLayer()).accesses.tokenProtection ?? createTokenProtection('pcwh');
      await rawWriteSecret(webhook.id, tp.sealSecret('webhook-secret:another-user', 'whsec_x'));
      loaded = await repo.getById(user, webhook.id);
    });

    after(async () => {
      if (loaded != null) loaded.stop();
      await receiver.close();
      await repo.deleteForUser(user);
    });

    it('[PCWH5] reactivated in memory (as by an API update), it still sends nothing', async () => {
      assert.strictEqual(loaded.secret, null);
      assert.strictEqual(loaded.secretUnreadable, true);
      assert.strictEqual(loaded.forStorage().secretUnreadable, undefined, 'the marker is never stored');
      loaded.state = 'active';
      await loaded.send('hello');
      await awaiting.delay(200);
      assert.strictEqual(receiver.getMessageCount(), 0, 'no unsigned call');
    });

    it('[PCWH6] webhooks.test (makeCall) fails without calling', async () => {
      await assert.rejects(loaded.makeCall(['test']), /does not open/);
      assert.strictEqual(receiver.getMessageCount(), 0, 'no unsigned call');
    });
  });

  describe('[WHSGR] signed retries', () => {
    const user = { id: 'whsg-user', username: 'whsg-user' };
    const http = require('node:http');
    const { createHmac } = require('node:crypto');
    const { generateWebhookSecret } = require('../../../src/webhooks/destination.ts');
    let receiver, webhook;
    const requests = [];
    before(async () => {
      receiver = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          requests.push({ header: req.headers['pryv-signature'], raw: Buffer.concat(chunks) });
          // the first call fails, the retry succeeds
          res.statusCode = requests.length === 1 ? 500 : 200;
          res.end();
        });
      });
      await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    });
    after(async () => {
      if (webhook != null) webhook.stop();
      receiver.closeAllConnections();
      await new Promise((resolve) => receiver.close(resolve));
    });

    it('[WHSG3] a retry is signed afresh, with a new time', async function () {
      this.timeout(10000);
      const secret = generateWebhookSecret();
      const repo = new WebhooksRepository(storage, userStorage);
      webhook = new Webhook({
        accessId: cuid(),
        url: 'http://127.0.0.1:' + receiver.address().port + '/whsg3',
        // over a second: the retry falls in another second
        minIntervalMs: 1100,
        webhooksRepository: repo,
        user,
        secret
      });
      await webhook.save();
      await webhook.send('hello');
      const deadline = Date.now() + 6000;
      while (requests.length < 2 && Date.now() < deadline) await awaiting.delay(50);
      assert.strictEqual(requests.length, 2, 'the call and its retry');
      const ts = [];
      for (const { header, raw } of requests) {
        const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
        assert.strictEqual(v1, createHmac('sha256', secret).update(t + '.').update(raw).digest('hex'));
        ts.push(Number(t));
      }
      assert.ok(ts[1] > ts[0], 'the retry carries a later time: ' + ts.join(', '));
      webhook.stop();
      await repo.deleteOne(user, webhook.id);
    });
  });

  describe('[WHST] stop() during a call', () => {
    const user = { id: 'whsg-user', username: 'whsg-user' };
    const http = require('node:http');
    let receiver;
    const counter = { received: 0 };
    before(async () => {
      // answers late, with an error: the copy is stopped while it waits
      receiver = http.createServer((req, res) => {
        counter.received++;
        req.resume();
        setTimeout(() => { res.statusCode = 500; res.end(); }, 300);
      });
      await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    });
    after(async () => {
      receiver.closeAllConnections();
      await new Promise((resolve) => receiver.close(resolve));
    });

    it('[WHST1] a copy stopped while its call is under way neither retries nor writes its run', async function () {
      this.timeout(10000);
      const repo = new WebhooksRepository(storage, userStorage);
      const webhook = new Webhook({
        accessId: cuid(),
        url: 'http://127.0.0.1:' + receiver.address().port + '/whst1',
        minIntervalMs: 50,
        maxRetries: 1,
        webhooksRepository: repo,
        user
      });
      await webhook.save();
      const sending = webhook.send('hello');
      const deadline = Date.now() + 3000;
      while (counter.received < 1 && Date.now() < deadline) await awaiting.delay(10);
      assert.strictEqual(counter.received, 1);
      webhook.stop();
      await sending;
      // well past the retry delays: nothing more is sent
      await awaiting.delay(500);
      assert.strictEqual(counter.received, 1, 'no retry after stop');
      assert.strictEqual(webhook.timeout, null);
      const stored = await repo.getById(user, webhook.id);
      assert.strictEqual(stored.state, 'active', 'the stopped copy did not deactivate the webhook');
      assert.strictEqual(stored.runCount, 0, 'the run of the stopped copy is not written');
      await webhook.send('later');
      await awaiting.delay(100);
      assert.strictEqual(counter.received, 1, 'a stopped copy does not send');
      await repo.deleteOne(user, webhook.id);
    });
  });

  describe('[WCAD-FIRE] fire-time access-validity check', () => {
    const postPath = '/should-not-fire';
    const url = 'http://127.0.0.1:' + PORT + postPath;
    const user = { id: 'wcad-fire-user', username: 'wcad-fire-user' };
    let mockServer;

    before(async () => {
      mockServer = new HttpServer(postPath, 200);
      await mockServer.listen();
    });

    after(() => {
      mockServer.close();
    });

    it('[WCADF1] when access is gone, marks webhook inactive and skips the HTTP call', async () => {
      const fakeAccessesStorage = {
        findOne: (_u, _q, _opts, cb) => cb(null, null) // access not found
      };
      const repo = new WebhooksRepository(storage, userStorage, fakeAccessesStorage);
      const webhook = new Webhook({
        accessId: cuid(),
        url,
        webhooksRepository: repo,
        user
      });
      await webhook.save();
      const before = mockServer.getMessages().length;
      await webhook.send('should-not-be-sent');
      assert.strictEqual(webhook.state, 'inactive');
      assert.strictEqual(mockServer.getMessages().length, before);
      const stored = await repo.getById(user, webhook.id);
      assert.strictEqual(stored.state, 'inactive');
      await repo.deleteOne(user, webhook.id);
    });

    it('[WCADF2] when access is tombstoned (deleted != null), marks webhook inactive', async () => {
      const fakeAccessesStorage = {
        findOne: (_u, q, _opts, cb) => cb(null, { id: q.id, deleted: 1700000000 })
      };
      const repo = new WebhooksRepository(storage, userStorage, fakeAccessesStorage);
      const webhook = new Webhook({
        accessId: cuid(),
        url,
        webhooksRepository: repo,
        user
      });
      await webhook.save();
      const before = mockServer.getMessages().length;
      await webhook.send('should-not-be-sent');
      assert.strictEqual(webhook.state, 'inactive');
      assert.strictEqual(mockServer.getMessages().length, before);
      await repo.deleteOne(user, webhook.id);
    });

    async function firesWith (accesses, accessId) {
      const fakeAccessesStorage = {
        findOne: (_u, q, _opts, cb) => cb(null, accesses[q.id] ?? null)
      };
      const repo = new WebhooksRepository(storage, userStorage, fakeAccessesStorage);
      const webhook = new Webhook({ accessId, url, webhooksRepository: repo, user });
      await webhook.save();
      const before = mockServer.getMessages().length;
      await webhook.send('maybe');
      const fired = mockServer.getMessages().length > before;
      await repo.deleteOne(user, webhook.id);
      return { fired, state: webhook.state };
    }

    it('[WCADF4] when access has expired, marks webhook inactive and skips the HTTP call', async () => {
      const id = cuid();
      const res = await firesWith({ [id]: { id, deleted: null, expires: timestamp.now() - 60 } }, id);
      assert.deepStrictEqual(res, { fired: false, state: 'inactive' });
      // not expired yet: fires
      const id2 = cuid();
      const live = await firesWith({ [id2]: { id: id2, deleted: null, expires: timestamp.now() + 3600 } }, id2);
      assert.deepStrictEqual(live, { fired: true, state: 'active' });
    });

    it('[WCADF5] a shared access without expiry stops with its expired managing app access, also when it was created with a caller id', async () => {
      for (const createdByOf of [(app) => app, (app) => app + ' some-caller']) {
        const app = cuid();
        const id = cuid();
        const res = await firesWith({
          [app]: { id: app, type: 'app', deleted: null, expires: timestamp.now() - 60 },
          [id]: { id, type: 'shared', deleted: null, expires: null, createdBy: createdByOf(app) }
        }, id);
        assert.deepStrictEqual(res, { fired: false, state: 'inactive' });
      }
      // managing app still valid, or platform-minted: fires
      const app = cuid();
      const id = cuid();
      const ok = await firesWith({
        [app]: { id: app, type: 'app', deleted: null, expires: timestamp.now() + 3600 },
        [id]: { id, type: 'shared', deleted: null, expires: null, createdBy: app }
      }, id);
      assert.deepStrictEqual(ok, { fired: true, state: 'active' });
      // managing access row absent: nothing to follow, fires
      const orphan = cuid();
      const orphanRes = await firesWith({ [orphan]: { id: orphan, type: 'shared', deleted: null, expires: null, createdBy: cuid() } }, orphan);
      assert.deepStrictEqual(orphanRes, { fired: true, state: 'active' });
      const sys = cuid();
      const sysRes = await firesWith({ [sys]: { id: sys, type: 'shared', deleted: null, expires: null, createdBy: 'system' } }, sys);
      assert.deepStrictEqual(sysRes, { fired: true, state: 'active' });
    });

    it('[WCADF6] an expired access that is still cached does not fire', async () => {
      const cache = require('cache').default;
      const id = cuid();
      const token = cuid();
      cache.setAccessLogic(user.id, { id, token, deleted: null, expires: timestamp.now() - 60 });
      try {
        // storage holds a live row: only the cached expired access can stop it
        const res = await firesWith({ [id]: { id, deleted: null, expires: timestamp.now() + 3600 } }, id);
        assert.deepStrictEqual(res, { fired: false, state: 'inactive' });
      } finally {
        cache.unsetAccessLogic(user.id, { id, token });
      }
    });

    it('[WCADF7] an access carrying the feature permission "webhooks: forbidden" does not fire; other settings and features do', async () => {
      const live = (permissions) => {
        const id = cuid();
        const row = { id, type: 'app', deleted: null, expires: null };
        if (permissions !== undefined) row.permissions = permissions;
        return { accesses: { [id]: row }, id };
      };
      const forbidden = live([{ streamId: '*', level: 'read' }, { feature: 'webhooks', setting: 'forbidden' }]);
      const res = await firesWith(forbidden.accesses, forbidden.id);
      assert.deepStrictEqual(res, { fired: false, state: 'inactive' });
      for (const permissions of [
        [{ feature: 'webhooks', setting: 'allowed' }],
        undefined,
        [{ feature: 'selfRevoke', setting: 'forbidden' }]
      ]) {
        const c = live(permissions);
        const ok = await firesWith(c.accesses, c.id);
        assert.deepStrictEqual(ok, { fired: true, state: 'active' }, JSON.stringify(permissions));
      }
    });

    it('[WCADF3] when access is live, fires normally', async () => {
      const fakeAccessesStorage = {
        findOne: (_u, q, _opts, cb) => cb(null, { id: q.id, deleted: null })
      };
      const repo = new WebhooksRepository(storage, userStorage, fakeAccessesStorage);
      const webhook = new Webhook({
        accessId: cuid(),
        url,
        webhooksRepository: repo,
        user
      });
      await webhook.save();
      const before = mockServer.getMessages().length;
      await webhook.send('should-fire');
      assert.strictEqual(webhook.state, 'active');
      assert.strictEqual(mockServer.getMessages().length, before + 1);
      await repo.deleteOne(user, webhook.id);
    });
  });
});

function makeUrl (path) {
  return 'http://127.0.0.1:' + PORT + path;
}
