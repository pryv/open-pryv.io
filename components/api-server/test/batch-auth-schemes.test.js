/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

/**
 * [BTAS] A batch call (`POST /<username>`) reads its credential like every
 * other route: a bare token, a Bearer or Basic Authorization header, or the
 * `auth` query parameter.
 */

describe('[BTAS] batch call credential forms', function () {
  this.timeout(30000);
  let fixtures, username, token, streamId;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = ('btas' + cuid.slug()).toLowerCase();
    token = cuid();
    streamId = 'btas-' + cuid.slug();
    const user = await fixtures.user(username);
    await user.stream({ id: streamId, name: streamId });
    await user.access({ type: 'app', token, name: 'btas-app', permissions: [{ streamId, level: 'read' }] });
  });

  after(async function () {
    await fixtures.clean();
  });

  const CALLS = [{ method: 'streams.get', params: {} }];

  function assertServed (res) {
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(Array.isArray(res.body.results), JSON.stringify(res.body));
    assert.equal(res.body.results.length, 1);
    assert.ok(Array.isArray(res.body.results[0].streams), JSON.stringify(res.body.results[0]));
    assert.ok(res.body.results[0].streams.some((s) => s.id === streamId));
  }

  it('[BTAS1] a bare token (unchanged)', async function () {
    assertServed(await coreRequest.post('/' + username).set('Authorization', token).send(CALLS));
  });

  it('[BTAS2] a Bearer header', async function () {
    assertServed(await coreRequest.post('/' + username).set('Authorization', 'Bearer ' + token).send(CALLS));
  });

  it('[BTAS3] a Basic header (the token as user name)', async function () {
    const basic = 'Basic ' + Buffer.from(token + ':').toString('base64');
    assertServed(await coreRequest.post('/' + username).set('Authorization', basic).send(CALLS));
  });

  it('[BTAS4] the auth query parameter', async function () {
    assertServed(await coreRequest.post('/' + username + '?auth=' + token).send(CALLS));
  });

  it('[BTAS5] a Bearer header with a trailing slash on the path', async function () {
    assertServed(await coreRequest.post('/' + username + '/').set('Authorization', 'Bearer ' + token).send(CALLS));
  });
});
