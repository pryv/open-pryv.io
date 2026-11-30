/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Shared secrets: the form of an item an events read returns.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const { redactForRead } = require('../src/guards.ts');

describe('[SSRU] shared secrets: an item as an events read returns it', function () {
  const item = {
    id: 'e1',
    type: 'shared-secret/item',
    streamIds: [':_shared-secrets:acc-1'],
    time: 1000,
    duration: 300,
    integrity: 'EVENT:0:sha256-x',
    content: {
      keyHash: 'a'.repeat(64),
      title: 't',
      status: 'pending',
      statusHistory: [{ status: 'pending', time: 1000 }],
      onConsumed: { message: 'gone', returnUrl: 'https://example.com/' },
      signature: { type: 'secret', value: 'passphrase' },
      secret: { token: 'live' }
    }
  };

  it('[SSRU1] drops the secret, the signature value and the key hash; keeps the metadata; never mutates', function () {
    const before = JSON.stringify(item);
    const out = redactForRead(item);
    assert.equal(JSON.stringify(item), before, 'the stored row is untouched');
    assert.equal(out.content.secret, undefined);
    assert.equal(out.content.keyHash, undefined);
    assert.deepEqual(out.content.signature, { type: 'secret' });
    assert.deepEqual([out.id, out.type, out.time, out.duration, out.integrity], [item.id, item.type, item.time, item.duration, item.integrity]);
    assert.deepEqual([out.content.title, out.content.status, out.content.statusHistory, out.content.onConsumed], [item.content.title, item.content.status, item.content.statusHistory, item.content.onConsumed]);
  });

  it('[SSRU2] an event outside the namespace, and a deletion record, come back as they are', function () {
    const other = { id: 'n1', type: 'note/txt', streamIds: ['diary'], content: { secret: 'mine', keyHash: 'k' } };
    assert.equal(redactForRead(other), other);
    const deleted = { id: 'd1', deleted: 1000 };
    assert.equal(redactForRead(deleted), deleted);
    const noContent = { id: 'x', streamIds: [':_shared-secrets:acc-1'], type: 'shared-secret/item' };
    assert.equal(redactForRead(noContent), noContent);
  });
});
