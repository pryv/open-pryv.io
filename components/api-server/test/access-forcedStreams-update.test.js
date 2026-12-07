/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

/**
 * The `forcedStreams` permission (held by accesses migrated from v1, and handed
 * down to the shared accesses they create) is server-owned: an access read back
 * shows it, an update that sends the permissions back as read is accepted, an
 * update cannot create, change or drop it.
 */
describe('[FSRT] accesses.update keeps the server-owned forced streams', function () {
  let fixtures, username, basePath, personalToken, parentToken, parentId;
  const FORCED = { feature: 'forcedStreams', streams: ['fsrt-forced'] };

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = cuid();
    basePath = `/${username}`;
    personalToken = cuid();
    parentToken = cuid();
    const user = await fixtures.user(username, {});
    await user.access({ type: 'personal', token: personalToken });
    await user.session(personalToken);
    await user.stream({ id: 'fsrt-a', name: 'A' });
    await user.stream({ id: 'fsrt-forced', name: 'forced' });
    const parent = await user.access({
      type: 'app',
      token: parentToken,
      permissions: [
        { streamId: 'fsrt-a', level: 'read' },
        { streamId: 'fsrt-forced', level: 'read' },
        FORCED
      ]
    });
    parentId = parent.attrs.id;
    await user.event({ id: cuid(), type: 'note/txt', content: 'outside', streamIds: ['fsrt-a'] });
    await user.event({ id: cuid(), type: 'note/txt', content: 'inside', streamIds: ['fsrt-a', 'fsrt-forced'] });
  });
  after(async () => {
    await fixtures.clean();
  });

  async function contentsFor (token) {
    const res = await coreRequest.get(`${basePath}/events`).set('Authorization', token).query({ streams: ['fsrt-a'] });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.events.map(e => e.content).sort();
  }

  async function readAccess (baseId) {
    const res = await coreRequest.get(`${basePath}/accesses`).set('Authorization', personalToken);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const base = baseId.split(':')[0];
    const found = res.body.accesses.find(a => a.id.split(':')[0] === base);
    assert.ok(found, 'access ' + baseId + ' not listed');
    return found;
  }

  function forcedEntries (permissions) {
    return permissions.filter(p => p.feature === 'forcedStreams');
  }

  async function createChild (name) {
    const res = await coreRequest.post(`${basePath}/accesses`).set('Authorization', parentToken)
      .send({ type: 'shared', name, permissions: [{ streamId: 'fsrt-a', level: 'read' }] });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.deepStrictEqual(forcedEntries(res.body.access.permissions), [FORCED]);
    return res.body.access;
  }

  it('[FSRT1] the creator sends a child\'s permissions back as read: accepted, the entry kept once', async function () {
    const child = await createChild('fsrt child 1');
    const res = await coreRequest.put(`${basePath}/accesses/${child.id}`).set('Authorization', parentToken)
      .send({ permissions: child.permissions });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(forcedEntries(res.body.access.permissions), [FORCED]);
    assert.deepStrictEqual(await contentsFor(child.token), ['inside']);
  });

  it('[FSRT2] the owner sends a child\'s permissions back as read, from a listing: accepted, the entry kept once', async function () {
    const child = await createChild('fsrt child 2');
    const listed = await readAccess(child.id);
    const res = await coreRequest.put(`${basePath}/accesses/${listed.id}`).set('Authorization', personalToken)
      .send({ permissions: listed.permissions });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(forcedEntries(res.body.access.permissions), [FORCED]);
    assert.deepStrictEqual(await contentsFor(child.token), ['inside']);
  });

  it('[FSRT3] a forcedStreams entry the access does not hold as sent is refused', async function () {
    const child = await createChild('fsrt child 3');
    const streamPerms = child.permissions.filter(p => p.feature == null);
    for (const entry of [
      { feature: 'forcedStreams', streams: ['fsrt-a'] },
      { feature: 'forcedStreams', streams: [] },
      { feature: 'forcedStreams', setting: 'forbidden' }
    ]) {
      const res = await coreRequest.put(`${basePath}/accesses/${child.id}`).set('Authorization', parentToken)
        .send({ permissions: [...streamPerms, entry] });
      assert.strictEqual(res.status, 403, JSON.stringify(entry) + ' ' + JSON.stringify(res.body));
    }
    assert.deepStrictEqual(await contentsFor(child.token), ['inside']);
  });

  it('[FSRT4] the owner updates the access holding them: kept, sent back or left out', async function () {
    const listed = await readAccess(parentId);
    const roundTrip = await coreRequest.put(`${basePath}/accesses/${listed.id}`).set('Authorization', personalToken)
      .send({ permissions: listed.permissions });
    assert.strictEqual(roundTrip.status, 200, JSON.stringify(roundTrip.body));
    assert.deepStrictEqual(forcedEntries(roundTrip.body.access.permissions), [FORCED]);

    const leftOut = await coreRequest.put(`${basePath}/accesses/${roundTrip.body.access.id}`).set('Authorization', personalToken)
      .send({ permissions: listed.permissions.filter(p => p.feature == null) });
    assert.strictEqual(leftOut.status, 200, JSON.stringify(leftOut.body));
    assert.deepStrictEqual(forcedEntries(leftOut.body.access.permissions), [FORCED]);
    assert.deepStrictEqual(await contentsFor(parentToken), ['inside']);
  });
});
