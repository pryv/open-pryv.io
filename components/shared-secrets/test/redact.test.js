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
const { redactForRead, contentQueryRefusal, isReadableItemPath } = require('../src/guards.ts');
const { validateAndNormalizeConditions } = require('storages/shared/contentQueryConditions.ts');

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
    assert.deepEqual([out.id, out.type, out.time, out.duration], [item.id, item.type, item.time, item.duration]);
    assert.equal('integrity' in out, false, 'a modified structure carries no integrity (the stored one covers the withheld fields)');
    assert.deepEqual([out.content.title, out.content.status, out.content.statusHistory, out.content.onConsumed], [item.content.title, item.content.status, item.content.statusHistory, item.content.onConsumed]);
  });

  it('[SSRU2] an event outside the namespace, and a deletion record, come back as they are', function () {
    const other = { id: 'n1', type: 'note/txt', streamIds: ['diary'], content: { secret: 'mine', keyHash: 'k' } };
    assert.equal(redactForRead(other), other);
    const deleted = { id: 'd1', deleted: 1000 };
    assert.equal(redactForRead(deleted), deleted);
    const noContent = { id: 'x', streamIds: [':_shared-secrets:acc-1'], type: 'shared-secret/item', integrity: 'i' };
    assert.deepEqual(redactForRead(noContent), { id: 'x', streamIds: [':_shared-secrets:acc-1'], type: 'shared-secret/item' });
  });

  it('[SSRU3] a query that reaches the namespace may test readable metadata only; the refusal depends on the query alone', function () {
    const errors = { invalidOperation: (msg) => Object.assign(new Error(msg), { id: 'invalid-operation' }), forbidden: (m) => new Error(m) };
    const conds = (raw) => validateAndNormalizeConditions(raw, 'content');
    const reaching = [{ any: [':_shared-secrets:', ':_shared-secrets:acc-1'], storeId: 'local' }];
    const viaAnd = [{ any: ['diary'], and: [{ any: [':_shared-secrets:acc-1'] }], storeId: 'local' }];
    const elsewhere = [{ any: ['diary', 'work'], and: [{ not: [':_shared-secrets:'] }], storeId: 'local' }];
    for (const raw of [
      [{ path: 'signature.value', prefix: 'a' }],
      [{ path: 'keyHash', prefix: '0' }],
      [{ path: 'secret.apiEndpoint', prefix: 'https://' }],
      [{ path: 'secret', exists: true }],
      [{ path: '$', eq: 'x' }],
      [{ path: 'signature', exists: true }],
      [{ path: 'status', eq: 'pending' }, { path: 'keyHash', eq: 'a' }]
    ]) {
      for (const queries of [reaching, viaAnd]) {
        const err = contentQueryRefusal(queries, conds(raw), errors);
        assert.ok(err != null, JSON.stringify(raw));
        assert.equal(err.data.id, 'shared-secret-content-query');
      }
      assert.equal(contentQueryRefusal(elsewhere, conds(raw), errors), null, 'a query that cannot reach items is left alone');
    }
    for (const raw of [[{ path: 'status', eq: 'pending' }], [{ path: 'title', prefix: 'S' }], [{ path: 'statusHistory', exists: true }], [{ path: 'onConsumed.message', exists: true }], [{ path: 'signature.type', eq: 'secret' }]]) {
      assert.equal(contentQueryRefusal(reaching, conds(raw), errors), null, JSON.stringify(raw));
    }
    assert.equal(contentQueryRefusal(reaching, undefined, errors), null);
    assert.equal(isReadableItemPath(null), false, 'the whole content');
    assert.equal(isReadableItemPath(['signature', 'type', 'x']), false);
  });
});
