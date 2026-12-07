/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [SCFS] The read-only access scope audit lists the accesses created by an
 * access holding forced streams (the `forcedStreams` feature of accesses
 * migrated from v1) that do not carry them: children created before forced
 * streams were handed down. Nothing is written.
 */

import assert from 'node:assert/strict';
import { auditAccessScope } from '../../src/accesses/scopeAudit.ts';

const creator = (extra) => ({
  id: 'scfs-app',
  type: 'app',
  token: 'scfs-app-token',
  permissions: [{ streamId: '*', level: 'read' }, ...extra]
});

const child = (id, extra = [], createdBy = 'scfs-app') => ({
  id,
  type: 'shared',
  token: id + '-token',
  createdBy,
  permissions: [{ streamId: 'diary', level: 'read' }, ...extra]
});

describe('[SCFS] access scope audit: children lacking their creator\'s forced streams', () => {
  it('[SCFS1] lists a child without the forced streams, with the missing ids', async () => {
    const accesses = [
      creator([{ feature: 'forcedStreams', streams: ['f-a'] }, { feature: 'forcedStreams', streams: ['f-b', 'f-a'] }]),
      child('scfs-none'),
      child('scfs-part', [{ feature: 'forcedStreams', streams: ['f-a'] }]),
      child('scfs-full', [{ feature: 'forcedStreams', streams: ['f-b', 'f-a'] }])
    ];
    const before = structuredClone(accesses);
    const res = await auditAccessScope('scfs-user', accesses);
    assert.deepEqual(res.forcedStreams, [
      { accessId: 'scfs-none', type: 'shared', creatorId: 'scfs-app', missingStreams: ['f-a', 'f-b'] },
      { accessId: 'scfs-part', type: 'shared', creatorId: 'scfs-app', missingStreams: ['f-b'] }
    ]);
    assert.equal(res.checked, 3);
    assert.deepEqual(res.findings, [], 'not a scope finding');
    assert.deepEqual(accesses, before, 'nothing is changed');
  });

  it('[SCFS2] a creator without forced streams, or a personal one, gives no such finding', async () => {
    const plain = await auditAccessScope('scfs-user', [creator([]), child('scfs-c1')]);
    assert.deepEqual(plain.forcedStreams, []);
    const personal = await auditAccessScope('scfs-user', [
      { id: 'scfs-pat', type: 'personal', token: 'scfs-pat-token', permissions: [] },
      child('scfs-c2', [], 'scfs-pat')
    ]);
    assert.deepEqual(personal.forcedStreams, []);
  });
});
