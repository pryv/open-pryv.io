/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { promisify } = require('node:util');
const cuid = require('cuid');
const storage = require('storage');
const storages = require('storages');
const { indexedUserId, unindexUserIds } = require('test-helpers/src/indexedUserIds.ts');
const { createTokenProtection } = require('business/src/accesses/tokenProtection.ts');

/**
 * The signing secret of a webhook is stored sealed (bound to the account);
 * the item above the engine carries it clear. Against the engine the run
 * selects (STORAGE_ENGINE), raw rows included.
 */
describe('[PCWH] webhook signing secrets at rest', function () {
  this.timeout(30000);
  let storageLayer, webhooks, accesses, engine, userId;
  const call = (obj, method, ...args) => promisify(obj[method].bind(obj))(...args);
  const tokensAtRest = () => storages.getTokensAtRest();
  const sealedPrefix = () => 'sealed:' + accesses.tokenProtection.kid + '.';

  function sqliteUserDb (uid) {
    const { UserBaseStorageDb } = require('storages/engines/sqlite/src/userBaseStorage/UserBaseStorageDb.ts');
    return UserBaseStorageDb.forUser(uid);
  }

  /** The stored secret, as stored. */
  async function rawSecret (uid, id) {
    if (engine === 'postgresql') {
      const res = await storages.databasePG.query('SELECT secret FROM webhooks WHERE user_id = $1 AND id = $2', [uid, id]);
      return res.rows[0]?.secret ?? null;
    }
    const udb = await sqliteUserDb(uid);
    return JSON.parse(udb.db.prepare('SELECT data FROM webhooks WHERE id = ?').get(id).data).secret ?? null;
  }

  async function rawWriteSecret (uid, id, value) {
    if (engine === 'postgresql') {
      await storages.databasePG.query('UPDATE webhooks SET secret = $1 WHERE user_id = $2 AND id = $3', [value, uid, id]);
      return;
    }
    const udb = await sqliteUserDb(uid);
    const d = JSON.parse(udb.db.prepare('SELECT data FROM webhooks WHERE id = ?').get(id).data);
    d.secret = value;
    udb.db.prepare('UPDATE webhooks SET data = ? WHERE id = ?').run(JSON.stringify(d), id);
  }

  async function conversionPass () {
    if (engine === 'postgresql') {
      return await require('storages/engines/postgresql/migrations/20261128_120100_webhook_secret_sealed.js').up({ db: storages.databasePG });
    }
    require('storages/engines/sqlite/src/user/AccessesSQLite.ts').removeTokenMarker();
    return await tokensAtRest().protectTokensAtRest();
  }

  function newWebhook (extra = {}) {
    return Object.assign({
      id: cuid(),
      accessId: 'pcwh-access-' + cuid(),
      url: 'https://receiver.example.com/' + cuid(),
      state: 'active',
      runCount: 0,
      failCount: 0,
      secret: 'pcwhsecret' + cuid()
    }, extra);
  }

  before(async () => {
    await storage.userLocalDirectory.init();
    storageLayer = await storage.getStorageLayer();
    webhooks = storageLayer.webhooks;
    accesses = storageLayer.accesses;
    engine = storageLayer.engine;
    userId = await indexedUserId();
  });
  after(async () => {
    await call(webhooks, 'removeAll', userId);
    unindexUserIds();
  });

  it('[PCWH1] the stored secret is sealed after a create and after a rotation; the item, and the webhook the service loads, carry the clear one', async () => {
    const w = newWebhook();
    const created = await call(webhooks, 'insertOne', userId, w);
    assert.strictEqual(created.secret, w.secret);
    let raw = await rawSecret(userId, w.id);
    assert.ok(raw.startsWith(sealedPrefix()), raw);
    assert.ok(!raw.includes(w.secret));
    const rotated = 'pcwhrotated' + cuid();
    await call(webhooks, 'updateOne', userId, { id: w.id }, { secret: rotated, modified: Date.now() / 1000 });
    raw = await rawSecret(userId, w.id);
    assert.ok(raw.startsWith(sealedPrefix()) && !raw.includes(rotated), raw);
    const found = await call(webhooks, 'findOne', userId, { id: w.id }, null);
    assert.strictEqual(found.secret, rotated);
    assert.strictEqual(found.state, 'active');
    // What signs the calls: the webhook as the service builds it from storage.
    const { Webhook } = require('business/src/webhooks/Webhook.ts');
    assert.strictEqual(new Webhook(found).secret, rotated);
    // A query cannot test it.
    await assert.rejects(call(webhooks, 'findOne', userId, { secret: rotated }, null), /stored sealed/);
  });

  it('[PCWH2] the conversion seals a secret written in clear; unprotect writes it back; rekey re-seals one under a previous key and reports one that does not open', async () => {
    const w = newWebhook();
    await call(webhooks, 'insertOne', userId, w);
    await rawWriteSecret(userId, w.id, w.secret); // as an image before this one wrote it
    assert.strictEqual((await call(webhooks, 'findOne', userId, { id: w.id }, null)).secret, w.secret, 'a clear value reads as itself');
    await conversionPass();
    assert.ok((await rawSecret(userId, w.id)).startsWith(sealedPrefix()));
    try {
      await tokensAtRest().unprotectTokensAtRest();
      assert.strictEqual(await rawSecret(userId, w.id), w.secret, 'unprotect writes it back in clear');
    } finally {
      await conversionPass();
    }
    assert.ok((await rawSecret(userId, w.id)).startsWith(sealedPrefix()));
    // rekey
    const previous = createTokenProtection('pcwh2-previous-' + cuid());
    const bad = newWebhook();
    await call(webhooks, 'insertOne', userId, bad);
    await rawWriteSecret(userId, w.id, previous.sealSecret('webhook-secret:' + userId, w.secret));
    await rawWriteSecret(userId, bad.id, previous.sealSecret('webhook-secret:another-user', bad.secret));
    try {
      const status = await tokensAtRest().tokensAtRestStatus();
      assert.ok(status.webhookSecrets.sealedOtherKeys[previous.kid] >= 2, JSON.stringify(status.webhookSecrets));
      const res = await tokensAtRest().rekeyTokensAtRest([previous]);
      assert.strictEqual(res.remaining, true, JSON.stringify(res));
      assert.ok((await rawSecret(userId, w.id)).startsWith(sealedPrefix()), 'the readable one is re-keyed');
      assert.ok((await rawSecret(userId, bad.id)).startsWith('sealed:' + previous.kid + '.'), 'the unreadable one is left');
      if (engine === 'postgresql') assert.deepStrictEqual(res.webhookSecretsUnreadable.filter((r) => r.id === bad.id), [{ userId, id: bad.id }]);
      assert.strictEqual((await call(webhooks, 'findOne', userId, { id: w.id }, null)).secret, w.secret);
    } finally {
      await call(webhooks, 'removeOne', userId, { id: bad.id });
    }
  });

  it('[PCWH3] a sealed secret tampered, or copied from another account: the webhook reads without it and inactive (its calls are not sent unsigned), nothing throws; a rotation makes it active again', async () => {
    const other = await indexedUserId();
    try {
      const tampered = newWebhook();
      const copied = newWebhook();
      const elsewhere = newWebhook();
      await call(webhooks, 'insertOne', userId, tampered);
      await call(webhooks, 'insertOne', userId, copied);
      await call(webhooks, 'insertOne', other, elsewhere);
      const raw = await rawSecret(userId, tampered.id);
      await rawWriteSecret(userId, tampered.id, raw.slice(0, -6) + (raw.slice(-6, -5) === 'A' ? 'B' : 'A') + raw.slice(-5));
      await rawWriteSecret(userId, copied.id, await rawSecret(other, elsewhere.id));
      for (const w of [tampered, copied]) {
        const found = await call(webhooks, 'findOne', userId, { id: w.id }, null);
        assert.ok(found != null);
        assert.strictEqual(found.secret, null, w.id);
        assert.strictEqual(found.state, 'inactive', w.id);
        assert.strictEqual(found.secretUnreadable, true, w.id);
        const { Webhook } = require('business/src/webhooks/Webhook.ts');
        const hook = new Webhook(found);
        assert.strictEqual(hook.forApi().signed, false);
        assert.strictEqual(hook.state, 'inactive');
      }
      const rotated = 'pcwh3rotated' + cuid();
      await call(webhooks, 'updateOne', userId, { id: tampered.id }, { secret: rotated });
      const healed = await call(webhooks, 'findOne', userId, { id: tampered.id }, null);
      assert.strictEqual(healed.secret, rotated);
      assert.strictEqual(healed.state, 'active');
      assert.strictEqual(healed.secretUnreadable, undefined, 'the marker was never stored');
    } finally {
      await call(webhooks, 'removeAll', other);
    }
  });

  it('[PCWH4] exportAll then importAll under another key and account: the secret clear above, stored under the new key', async () => {
    const src = await indexedUserId();
    const dst = await indexedUserId();
    const otherTp = createTokenProtection('pcwh4-other-key-' + cuid());
    const otherStore = engine === 'postgresql'
      ? new (require('storages/engines/postgresql/src/user/WebhooksPG.ts').WebhooksPG)(storages.databasePG, otherTp)
      : new (require('storages/engines/sqlite/src/user/WebhooksSQLite.ts').WebhooksSQLite)(otherTp);
    try {
      const w = newWebhook();
      await call(webhooks, 'insertOne', src, w);
      const exported = await call(webhooks, 'exportAll', src);
      assert.strictEqual(exported.find((x) => x.id === w.id).secret, w.secret);
      await call(otherStore, 'importAll', dst, exported);
      const imported = await call(otherStore, 'exportAll', dst);
      assert.strictEqual(imported.find((x) => x.id === w.id).secret, w.secret);
      const raw = await rawSecret(dst, w.id);
      assert.ok(raw.startsWith('sealed:' + otherTp.kid + '.'), raw);
    } finally {
      await call(webhooks, 'removeAll', src);
      await call(otherStore, 'removeAll', dst);
    }
  });
});
