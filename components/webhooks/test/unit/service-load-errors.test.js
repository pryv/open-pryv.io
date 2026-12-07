/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');

require('api-server/test/test-helpers');
const { produceStorageConnection } = require('api-server/test/test-helpers');
const { WebhooksService } = require('../../src/service.ts');

describe('[WHSE] webhooks service: loading a webhook from a pubsub message', function () {
  let service, logs;

  before(async function () {
    await produceStorageConnection();
  });

  beforeEach(function () {
    logs = { error: [], warn: [], info: [] };
    const logger = {
      error: (m) => logs.error.push(m),
      warn: (m) => logs.warn.push(m),
      info: (m) => logs.info.push(m),
      debug: () => {}
    };
    service = new WebhooksService({ logger, storage: { webhooks: {}, events: {}, accesses: {} }, settings: { get: () => null } });
  });

  it('[WHSE1] a storage failure while loading is logged, never a rejection of the listener', async function () {
    service.repository.getById = async () => { throw new Error('storage down'); };
    await service.onCreate({ username: 'whse-nobody', webhook: { id: 'whse-hook' } });
    assert.strictEqual(logs.error.length, 1, JSON.stringify(logs));
    assert.match(logs.error[0], /whse-hook/);
    assert.match(logs.error[0], /storage down/);
  });

  it('[WHSE2] a reactivation of a webhook no longer in storage is not logged as reactivated', async function () {
    const copy = { id: 'whse-hook', stop () {} };
    service.webhooks.set('whse-nobody', [copy]);
    service.repository.getById = async () => null;
    await service.activateWebhook('whse-nobody', { id: 'whse-hook' });
    assert.ok(!logs.info.some((m) => /Reactivated/.test(m)), JSON.stringify(logs));
    assert.ok(logs.warn.some((m) => /not found in storage/.test(m)), JSON.stringify(logs));
  });

  it('[WHSE3] a reactivation whose load fails is logged by the activation listener', async function () {
    service.webhooks.set('whse-nobody', [{ id: 'whse-hook', stop () {} }]);
    service.repository.getById = async () => { throw new Error('storage down'); };
    await service.onActivate({ username: 'whse-nobody', webhook: { id: 'whse-hook' } });
    assert.strictEqual(logs.error.length, 1, JSON.stringify(logs));
    assert.match(logs.error[0], /to activate it: storage down/);
    assert.ok(!logs.info.some((m) => /Reactivated/.test(m)));
  });
});
