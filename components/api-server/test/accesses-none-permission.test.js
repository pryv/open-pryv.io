/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

/**
 * A `level: 'none'` permission withholds a stream: it needs no `defaultName`
 * in accesses.checkApp, and accesses.create / accesses.update never create
 * nor untrash the stream it names. Other levels keep their rules.
 */

const { getMall } = require('mall');
const accessState = require('../src/routes/reg/accessState.ts');

describe('[NONP] accesses: `none` permissions need no defaultName and create no stream', function () {
  let username, basePath, personalToken, fixtureUser, mall;
  let existing, trashed;

  before(async function () {
    await initTests();
    await initCore();
    mall = await getMall();
    const fixtures = getNewFixture();
    username = cuid();
    basePath = '/' + username + '/accesses';
    fixtureUser = await fixtures.user(username);
    personalToken = cuid();
    await fixtureUser.access({ type: 'personal', token: personalToken });
    await fixtureUser.session(personalToken);
    existing = await fixtureUser.stream({ id: 'existing-' + username, name: 'Existing ' + username });
    trashed = await fixtureUser.stream({ id: 'trashed-' + username, name: 'Trashed ' + username, trashed: true });
  });

  after(async () => {
    await accessState.clear();
  });

  function id (prefix) { return prefix + '-' + cuid().slice(-8).toLowerCase(); }
  async function streamOf (streamId) {
    return await mall.streams.getOneWithNoChildren(username, streamId);
  }
  async function checkApp (requestedPermissions) {
    return await coreRequest.post(basePath + '/check-app').set('Authorization', personalToken)
      .send({ requestingAppId: id('none-app'), requestedPermissions });
  }

  it('[NONE1] checkApp: a `none` entry without defaultName is accepted next to a read entry and returned without defaultName', async function () {
    const diary = id('diary');
    const hidden = id('diary-private');
    const res = await checkApp([
      { streamId: diary, level: 'read', defaultName: 'Diary' },
      { streamId: hidden, level: 'none' },
    ]);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.error, undefined);
    assert.deepStrictEqual(res.body.checkedPermissions, [
      { streamId: diary, level: 'read', defaultName: 'Diary' },
      { streamId: hidden, level: 'none' },
    ]);
  });

  it('[NONE2] checkApp: a `none` entry on an existing stream carries its name; a defaultName given is dropped and never screened', async function () {
    const res = await checkApp([
      { streamId: existing.attrs.id, level: 'none' },
      // Named like an existing stream: a read entry would get a suffixed
      // proposal and an item-already-exists notice; a `none` entry neither.
      { streamId: id('collides'), level: 'none', defaultName: existing.attrs.name },
      // Named like an account field: refused for a creating entry only.
      { streamId: 'email', level: 'none', defaultName: 'Email' },
    ]);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.error, undefined);
    const [onExisting, collides, email] = res.body.checkedPermissions;
    assert.deepStrictEqual(onExisting, { streamId: existing.attrs.id, level: 'none', name: existing.attrs.name });
    assert.strictEqual(collides.defaultName, undefined);
    assert.strictEqual(collides.name, undefined);
    assert.strictEqual(email.defaultName, undefined);
  });

  it('[NONE3] checkApp: a `read` entry without defaultName is still refused', async function () {
    const res = await checkApp([{ streamId: id('nodefault'), level: 'read' }]);
    assert.strictEqual(res.status, 400, JSON.stringify(res.body));
    assert.strictEqual(res.body.error.id, 'invalid-parameters-format');
  });

  it('[NONE4] accesses.create: a `none` entry with defaultName creates no stream; a `read` entry with one still does', async function () {
    const created = id('created');
    const withheld = id('withheld');
    const res = await coreRequest.post(basePath).set('Authorization', personalToken).send({
      name: id('create'),
      type: 'app',
      permissions: [
        { streamId: created, level: 'read', defaultName: 'Created' },
        { streamId: withheld, level: 'none', defaultName: 'Withheld' },
        { streamId: 'email', level: 'none', defaultName: 'Email' },
      ],
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.strictEqual((await streamOf(created))?.name, 'Created');
    assert.strictEqual(await streamOf(withheld), null);
    assert.strictEqual(await streamOf('email'), null);
    assert.ok(res.body.access.permissions.some((p) => p.streamId === withheld && p.level === 'none' && p.defaultName === undefined));
  });

  it('[NONE5] accesses.update: a `none` entry with defaultName creates no stream', async function () {
    const withheld = id('upd-withheld');
    const createRes = await coreRequest.post(basePath).set('Authorization', personalToken).send({
      name: id('update'),
      permissions: [{ streamId: existing.attrs.id, level: 'read' }],
    });
    assert.strictEqual(createRes.status, 201, JSON.stringify(createRes.body));
    const res = await coreRequest.put(basePath + '/' + createRes.body.access.id).set('Authorization', personalToken).send({
      permissions: [
        { streamId: existing.attrs.id, level: 'read' },
        { streamId: withheld, level: 'none', defaultName: 'Withheld' },
      ],
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(await streamOf(withheld), null);
  });

  it('[NONE6] a trashed stream named by a `none` entry with defaultName stays trashed', async function () {
    const res = await coreRequest.post(basePath).set('Authorization', personalToken).send({
      name: id('trashed'),
      permissions: [
        { streamId: existing.attrs.id, level: 'read' },
        { streamId: trashed.attrs.id, level: 'none', defaultName: 'Back' },
      ],
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const stream = await streamOf(trashed.attrs.id);
    assert.ok(stream != null);
    assert.strictEqual(stream.trashed, true);
  });

  it('[NONE7] an auth request with a `none` mask: checkApp, create and ACCEPTED go through, the masked stream is not created', async function () {
    const diary = id('ra-diary');
    const hidden = id('ra-private');
    const appId = id('ra-app');
    const requested = [
      { streamId: diary, level: 'read', defaultName: 'Diary' },
      { streamId: hidden, level: 'none' },
    ];
    const reqRes = await coreRequest.post('/reg/access').send({ requestingAppId: appId, requestedPermissions: requested });
    assert.strictEqual(reqRes.status, 201, JSON.stringify(reqRes.body));
    const poll = await coreRequest.get('/reg/access/' + reqRes.body.key);
    assert.strictEqual(poll.status, 201, JSON.stringify(poll.body));
    const check = await coreRequest.post(basePath + '/check-app').set('Authorization', personalToken)
      .send({ requestingAppId: appId, requestedPermissions: poll.body.requestedPermissions });
    assert.strictEqual(check.status, 200, JSON.stringify(check.body));
    const create = await coreRequest.post(basePath).set('Authorization', personalToken)
      .send({ name: appId, type: 'app', permissions: check.body.checkedPermissions });
    assert.strictEqual(create.status, 201, JSON.stringify(create.body));
    const accept = await coreRequest.post('/reg/access/' + reqRes.body.key).send({
      status: 'ACCEPTED',
      username,
      token: create.body.access.token,
      apiEndpoint: create.body.access.apiEndpoint,
    });
    assert.strictEqual(accept.status, 200, JSON.stringify(accept.body));
    assert.strictEqual(accept.body.status, 'ACCEPTED');
    assert.strictEqual((await streamOf(diary))?.name, 'Diary');
    assert.strictEqual(await streamOf(hidden), null);
  });
});
