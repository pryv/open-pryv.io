/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

require('test-helpers/src/api-server-tests-config.ts');
const assert = require('node:assert/strict');
const { SeriesMetadataImpl } = require('../../src/metadata_cache.ts');
const { AccessLogic } = require('business/src/accesses/AccessLogic.ts');

// Local stream tree: A > A/B ; Z
const PARENTS = { A: null, 'A/B': 'A', Z: null };

async function logic (access) {
  const l = new AccessLogic('ccu30-user', access);
  l._parentIdOf = async (storeId, id) => storeId === 'local' ? (PARENTS[id] ?? null) : null;
  await l.loadPermissions();
  return l;
}

async function seriesPermissions (access, streamIds) {
  const meta = new SeriesMetadataImpl(access, { username: 'ccu30' }, { id: 'ev', type: 'series:mass/kg', time: 0, trashed: false, deleted: null, streamIds }, 'author');
  await meta.init();
  return { read: meta.canRead(), write: meta.canWrite() };
}

/**
 * [CCU30] An HF series is judged with the access as MethodContext hands it
 * over: a shared access limited to its managing access reads and writes a
 * series no more than that managing access does now.
 */
describe('[CCU30] HF series permissions of a shared access limited to its managing access', function () {
  it('[CCU30] read and write refused on a stream the managing access lost or reads only; its own again once detached', async function () {
    const child = await logic({ id: 'ccu30-shared', type: 'shared', token: 't', createdBy: 'ccu30-app', permissions: [{ streamId: 'A', level: 'contribute' }, { streamId: 'Z', level: 'contribute' }] });
    assert.deepEqual(await seriesPermissions(child, ['A/B']), { read: true, write: true }, 'unattached: its own');
    child.attachManagingAccess(await logic({ id: 'ccu30-app', type: 'app', token: 'ta', permissions: [{ streamId: 'A', level: 'read' }, { streamId: 'Z', level: 'contribute' }] }));
    assert.deepEqual(await seriesPermissions(child, ['A/B']), { read: true, write: false }, 'the managing access reads A only');
    assert.deepEqual(await seriesPermissions(child, ['Z']), { read: true, write: true }, 'control: Z held by both');
    child.attachManagingAccess(await logic({ id: 'ccu30-app', type: 'app', token: 'ta', permissions: [{ streamId: 'Z', level: 'contribute' }] }));
    assert.deepEqual(await seriesPermissions(child, ['A/B']), { read: false, write: false }, 'the managing access lost A');
    child.attachManagingAccess(null);
    assert.deepEqual(await seriesPermissions(child, ['A/B']), { read: true, write: true }, 'detached: its own again');
  });
});
