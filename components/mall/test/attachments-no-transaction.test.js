/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { MallUserEvents } = require('../src/MallUserEvents.ts');

// Adding attachments is not part of a mall transaction (the file is stored,
// then the event updated): the methods take none, so no caller can believe
// its attachments ride one.
describe('[MATX] mall attachments take no transaction', function () {
  it('[MATX1] createWithAttachments(userId, event, items) and addAttachment(userId, eventId, item)', function () {
    assert.strictEqual(MallUserEvents.prototype.createWithAttachments.length, 3);
    assert.strictEqual(MallUserEvents.prototype.addAttachment.length, 3);
  });
});
