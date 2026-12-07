/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [FSIH] An access holding forced streams (the `forcedStreams` feature
 * permission of accesses migrated from v1 tag permissions) hands them down to
 * every access it creates or updates, so the child's event reads stay inside
 * them too.
 */

import assert from 'node:assert/strict';
import { AccessLogic } from '../../src/accesses/AccessLogic.ts';

async function app (extra) {
  const logic = new AccessLogic('fsih-user', {
    id: 'fsih-access',
    type: 'app',
    token: 'fsih-token',
    permissions: [{ streamId: '*', level: 'read' }, ...extra],
  });
  await logic.loadPermissions();
  return logic;
}

async function childOf (candidate) {
  const child = new AccessLogic('fsih-user', { id: 'fsih-child', type: 'shared', token: 'fsih-child-token', permissions: candidate.permissions });
  await child.loadPermissions();
  return child;
}

describe('[FSIH] AccessLogic: forced streams are handed down to child accesses', () => {
  it('[FSIH1] a child created by an access with forced streams gets the same forced streams', async () => {
    const parent = await app([{ feature: 'forcedStreams', streams: ['forced-a', 'forced-b'] }]);
    const candidate = { type: 'shared', permissions: [{ streamId: 'diary', level: 'read' }] };
    assert.equal(await parent.canCreateAccess(candidate), true);
    const child = await childOf(candidate);
    assert.deepEqual(child.getForcedStreamsGetEventsStreamIds('local'), ['forced-a', 'forced-b']);
  });

  it('[FSIH2] the scope check of an update hands them down too, the union of every forcedStreams entry', async () => {
    const parent = await app([
      { feature: 'forcedStreams', streams: ['forced-a'] },
      { feature: 'forcedStreams', streams: ['forced-b', 'forced-a'] }
    ]);
    const candidate = { type: 'shared', permissions: [{ streamId: 'diary', level: 'read' }] };
    assert.equal(await parent.canManageAsChild(candidate), true);
    const child = await childOf(candidate);
    assert.deepEqual(child.getForcedStreamsGetEventsStreamIds('local'), ['forced-a', 'forced-b']);
  });

  it('[FSIH3] an access without forced streams adds none', async () => {
    const parent = await app([]);
    const candidate = { type: 'shared', permissions: [{ streamId: 'diary', level: 'read' }] };
    assert.equal(await parent.canCreateAccess(candidate), true);
    assert.equal(candidate.permissions.some((p) => p.feature === 'forcedStreams'), false);
  });

  it('[FSIH4] a child cannot ask for forced streams of its own', async () => {
    const parent = await app([{ feature: 'forcedStreams', streams: ['forced-a'] }]);
    const candidate = { type: 'shared', permissions: [{ streamId: 'diary', level: 'read' }, { feature: 'forcedStreams', streams: [] }] };
    assert.equal(await parent.canCreateAccess(candidate), false);
  });
});
