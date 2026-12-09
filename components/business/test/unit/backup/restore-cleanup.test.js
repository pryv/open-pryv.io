/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('assert');
const { restoreSourceKeptReason } = require('../../../src/backup/restoreCleanup.ts');

/**
 * [RSCL] bin/backup.js --delete-on-success / --move-on-success act on a fully
 * successful restore only: otherwise the backup may be the only copy of an
 * account, or the one a rerun needs.
 */
describe('[RSCL] backup/restoreSourceKeptReason', function () {
  const ok = { verifyIncomplete: false };
  const a = { userId: 'a', username: 'a' };
  const b = { userId: 'b', username: 'b' };

  it('[RSCL1] every account restored, nothing pending: the source may go', () => {
    assert.strictEqual(restoreSourceKeptReason({ restored: [a, b], skipped: [], conflicts: [], erasedSince: [], deleted: [], restoredStampFailed: [] }, ok), null);
    assert.strictEqual(restoreSourceKeptReason({ restored: [a] }, ok), null);
  });

  it('[RSCL2] an erasure record not marked restored (exit 4) keeps the source the rerun needs', () => {
    const reason = restoreSourceKeptReason({ restored: [a], restoredStampFailed: [a] }, ok);
    assert.match(reason, /run this restore again from it with --restore-erased/);
  });

  it('[RSCL3] an account skipped, in conflict, erased since or deleted along the chain keeps the source; one account listed twice counts once', () => {
    for (const key of ['skipped', 'conflicts', 'erasedSince', 'deleted']) {
      assert.match(restoreSourceKeptReason({ restored: [a], [key]: [b] }, ok), /^1 account\(s\) of it not restored/, key);
    }
    assert.match(restoreSourceKeptReason({ restored: [a], skipped: [b], conflicts: [b] }, ok), /^1 account/);
  });

  it('[RSCL5] a restored account that did not get back a unique value, alias, external id, DNS record or retained managed data keeps the source', () => {
    const cases = [
      [{ uniqueValuesLost: 2 }, /^2 unique value\(s\) of it not restored/],
      [{ aliases: { restored: 1, refused: [{ alias: 'x' }] } }, /^1 alias\(es\) of it not restored/],
      [{ externalIds: { restored: 0, lost: 1, namespaceMissing: 0, invalid: 0 } }, /^1 external id\(s\)/],
      [{ externalIds: { restored: 0, lost: 0, namespaceMissing: 1, invalid: 1 } }, /^2 external id\(s\)/],
      [{ dnsRecords: { written: [], kept: 0, differing: ['core'], skipped: [] } }, /^1 DNS record\(s\)/],
      [{ dnsRecords: { written: [], kept: 0, differing: [], skipped: [{ subdomain: 'x' }] } }, /^1 DNS record\(s\)/],
      [{ managedRetained: { restored: [], skipped: [{ userId: 'z' }] } }, /^1 retained managed data set\(s\)/]
    ];
    for (const [part, re] of cases) {
      const reason = restoreSourceKeptReason({ restored: [a], ...part }, ok);
      assert.match(reason, re, JSON.stringify(part));
      assert.match(reason, /may hold the only copy/);
    }
    assert.match(restoreSourceKeptReason({ restored: [a], uniqueValuesLost: 1, aliases: { refused: [{}] } }, ok), /^1 unique value\(s\), 1 alias\(es\) of it/);
    // the summaries of a clean restore keep nothing
    const clean = {
      restored: [a],
      uniqueValuesLost: 0,
      aliases: { restored: 2, refused: [] },
      externalIds: { restored: 3, lost: 0, namespaceMissing: 0, invalid: 0 },
      dnsRecords: { written: ['a'], kept: 1, differing: [], skipped: [] },
      managedRetained: { restored: [b], skipped: [] }
    };
    assert.strictEqual(restoreSourceKeptReason(clean, ok), null);
  });

  it('[RSCL4] verification incomplete or failed, or nothing restored, keeps the source', () => {
    assert.match(restoreSourceKeptReason({ restored: [a] }, { verifyIncomplete: true }), /integrity verification/);
    assert.strictEqual(restoreSourceKeptReason({ restored: [] }, ok), 'nothing was restored');
  });
});
