/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

// A NUL character (U+0000) is valid Unicode but PostgreSQL refuses it in jsonb
// and in text columns (the write answered 500 there; SQLite stored it): it is
// refused in input like a lone UTF-16 surrogate, by the method dispatcher, the
// routes outside it and the events.get conditions given as JSON strings.
describe('[INUL] NUL characters in input', function () {
  this.timeout(60_000);

  const { injectTestConfigSnapshot } = require('test-helpers');
  const NUL = '\u0000';

  let fixtures, username, token;
  let restoreConfig = null;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = 'inul-' + cuid().slice(-8);
    token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    await user.stream({ id: 'inul', name: 'inul' });
  });

  afterEach(function () {
    if (restoreConfig != null) { restoreConfig(); restoreConfig = null; }
  });

  after(async function () {
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  function assertRefused (res, label, where) {
    assert.strictEqual(res.status, 400, label + ': ' + res.status + ' ' + JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'invalid-parameters-format', label + ': ' + JSON.stringify(res.body));
    assert.strictEqual(res.body.error.message, 'Invalid parameters: ' + where + ' holds a NUL character (U+0000), which cannot be stored.', label);
  }

  const events = () => '/' + username + '/events';

  it('[INUL1] a method call refuses one in a clientData value or key, a content string, a description, a stream name', async function () {
    const post = (body) => coreRequest.post(events()).set('Authorization', token).send({ streamIds: ['inul'], type: 'note/txt', content: 'x', ...body });
    assertRefused(await post({ clientData: { a: 'x' + NUL + 'y' } }), 'clientData value', 'clientData.a');
    assertRefused(await post({ clientData: { ['k' + NUL]: 1 } }), 'clientData key', 'clientData["k?"]');
    assertRefused(await post({ content: 'x' + NUL + 'y' }), 'content', 'content');
    assertRefused(await post({ description: 'd' + NUL }), 'description', 'description');
    assertRefused(await coreRequest.post('/' + username + '/streams').set('Authorization', token).send({ id: 'inul-s', name: 's' + NUL }), 'stream name', 'name');
    const list = await coreRequest.get(events()).set('Authorization', token).query({ streams: ['inul'] });
    assert.strictEqual(list.status, 200, list.text);
    assert.deepStrictEqual(list.body.events, [], 'nothing stored');
    // Without the character, the same write is accepted.
    assert.strictEqual((await post({ clientData: { a: 'xy' } })).status, 201);
  });

  it('[INUL2] a query string carrying one (%00) is refused, and an events.get condition holding one', async function () {
    const viaQuery = await coreRequest.get(events() + '?types[]=note%00txt').set('Authorization', token);
    assertRefused(viaQuery, 'query', 'types[0]');
    const condition = await coreRequest.get(events()).set('Authorization', token).query({ content: JSON.stringify([{ path: '$', eq: 'x' + NUL }]) });
    assert.strictEqual(condition.status, 400, condition.text);
    assert.strictEqual(condition.body.error?.id, 'invalid-parameters-format', condition.text);
    assert.ok(/must not hold a NUL character/.test(condition.body.error.message), condition.body.error.message);
  });

  it('[INUL3] a route outside the dispatcher refuses one (POST /reg/access)', async function () {
    assertRefused(await coreRequest.post('/reg/access').send({ requestingAppId: 'inul-app', requestedPermissions: [{ streamId: 'inul-new', level: 'read', defaultName: 'x' + NUL }] }),
      '/reg/access', 'requestedPermissions[0].defaultName');
  });

  it('[INUL4] OAuth2 routes answer one with the RFC 6749 invalid_request error and a fixed description', async function () {
    restoreConfig = injectTestConfigSnapshot({ oauth: { consentUrl: 'https://auth.test/oauth2-authorize', stateKey: 'inul-oauth-state-key-' + 'x'.repeat(24) } });
    const res = await coreRequest.post('/oauth2/token').send({ grant_type: 'authorization_code', code: 'c' + NUL, client_id: 'inul-client', code_verifier: 'v'.repeat(43) });
    assert.strictEqual(res.status, 400, res.text);
    assert.strictEqual(res.body.error, 'invalid_request', res.text);
    assert.strictEqual(res.body.error_description, 'A parameter holds a NUL character, which cannot be stored.');
  });
});
