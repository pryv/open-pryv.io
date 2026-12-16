/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global assert, audit, cuid, initTests */

/**
 * [AUNA] A record of an action the audit filter does not know (an id absent
 * from ApiMethods.ts) is refused as such, and counted as a lost record.
 */

const lossCounter = require('audit/src/lossCounter.ts');

describe('[AUNA] audit: an unknown action', function () {
  before(async () => {
    await initTests();
  });

  it('[AUNA1] is refused with its id and counted as a lost record; a known one the filter drops goes on as before', async () => {
    const userId = 'auna' + cuid();
    const before = lossCounter.snapshot().lost.byReason['invalid-record'];
    await assert.rejects(audit.eventForUser(userId, { createdBy: 'system', streamIds: ['action-no.such.action'], type: 'audit-log/account', content: { action: 'no.such.action' } }, 'no.such.action'),
      /unknown audit action "no\.such\.action"/);
    assert.strictEqual(lossCounter.snapshot().lost.byReason['invalid-record'] - before, 1);
    const lost = lossCounter.snapshot().lost.total;
    await audit.eventForUser(userId, { createdBy: 'system', streamIds: ['action-service.info'], type: 'audit-log/pryv-api', content: { action: 'service.info', source: { name: 'http' } } }, 'service.info');
    assert.strictEqual(lossCounter.snapshot().lost.total, lost, 'not audited: nothing written, nothing lost');
  });
});
