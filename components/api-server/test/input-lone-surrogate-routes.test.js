/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

// The routes that answer without the API call dispatcher (registration and
// access requests, /system administration, OAuth2) refuse a lone UTF-16
// surrogate in their JSON body the same way, each in its own error format;
// and a refused multipart upload leaves no temp file behind.
describe('[ISRT] lone UTF-16 surrogates on routes outside the method dispatcher', function () {
  this.timeout(60_000);

  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const { injectTestConfigSnapshot, pollUntil } = require('test-helpers');

  const HIGH = 'a\ud800b';
  const LOW = 'a\udc00b';
  const EMOJI = 'ok 😀 ok';

  let fixtures, username, token, adminKey, platformDB;
  let restoreConfig = null;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = 'isrt-' + cuid().slice(-8);
    token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    await user.stream({ id: 'isrt', name: 'isrt' });
    adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
    platformDB = require('storages').platformDB;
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
    assert.strictEqual(res.body.error.message.startsWith('Invalid parameters: ' + where + ' holds a lone UTF-16 surrogate'), true, label + ': ' + res.body.error.message);
  }

  it('[ISRT1] POST /reg/access refuses one in a requested permission, and takes an emoji', async function () {
    const permissions = (defaultName) => [{ streamId: 'isrt-new', level: 'read', defaultName }];
    assertRefused(await coreRequest.post('/reg/access').send({ requestingAppId: 'isrt-app', requestedPermissions: permissions('x' + HIGH) }),
      'defaultName', 'requestedPermissions[0].defaultName');
    assertRefused(await coreRequest.post('/reg/access').send({ requestingAppId: 'isrt-app', requestedPermissions: permissions('x'), clientData: { ['k' + LOW]: 1 } }),
      'clientData key', 'clientData["ka?b"]');
    const ok = await coreRequest.post('/reg/access').send({ requestingAppId: 'isrt-app', requestedPermissions: permissions(EMOJI) });
    assert.strictEqual(ok.status, 201, ok.text);
  });

  it('[ISRT2] a /system route that answers without the dispatcher refuses one (mail template)', async function () {
    const type = 'isrt-' + cuid().slice(-8);
    const put = (pug) => coreRequest.put('/system/admin/mail/templates/' + type + '/en/html').set('authorization', adminKey).send({ pug });
    try {
      assertRefused(await put('p ' + HIGH), 'pug', 'pug');
      assert.strictEqual((await platformDB.getAllMailTemplates()).some((r) => r.type === type), false, 'nothing stored');
      assert.strictEqual((await put('p ' + EMOJI)).status, 204);
      // the gate refuses an unauthenticated call first, as before
      const anonymous = await coreRequest.put('/system/admin/mail/templates/' + type + '/en/html').send({ pug: 'p ' + HIGH });
      assert.strictEqual(anonymous.status, 404, anonymous.text);
    } finally {
      for (const r of await platformDB.getAllMailTemplates()) {
        if (r.type === type) await platformDB.deleteMailTemplate(r.type, r.lang, r.part);
      }
    }
  });

  it('[ISRT3] OAuth2 routes answer one with the RFC 6749 invalid_request error', async function () {
    restoreConfig = injectTestConfigSnapshot({ oauth: { consentUrl: 'https://auth.test/oauth2-authorize', stateKey: 'isrt-oauth-state-key-' + 'x'.repeat(24) } });
    for (const [label, req] of [
      ['token', coreRequest.post('/oauth2/token').send({ grant_type: 'authorization_code', code: 'c' + HIGH, client_id: 'isrt-client', code_verifier: 'v'.repeat(43) })],
      ['authorize', coreRequest.post('/oauth2/authorize').send({ response_type: 'code', client_id: 'isrt' + LOW, redirect_uri: 'https://client.example/cb' })]
    ]) {
      const res = await req;
      assert.strictEqual(res.status, 400, label + ': ' + res.status + ' ' + res.text);
      assert.strictEqual(res.body.error, 'invalid_request', label + ': ' + res.text);
      assert.strictEqual(res.body.error_description, 'A parameter holds a lone UTF-16 surrogate, which is not valid Unicode text.', label);
      // RFC 6749 section 5.2: error_description is %x20-21 / %x23-5B / %x5D-7E
      assert.match(res.body.error_description, /^[\x20\x21\x23-\x5b\x5d-\x7e]*$/, label);
      assert.strictEqual(res.headers['cache-control'], 'no-store', label);
    }
  });

  it('[ISRT5] POST /reg/records keeps its 404 for a caller without the admin key, then refuses one', async function () {
    const body = { subdomain: 'isrt-' + cuid().slice(-6), records: { txt: ['v' + HIGH] } };
    const anonymous = await coreRequest.post('/reg/records').send(body);
    assert.strictEqual(anonymous.status, 404, anonymous.text);
    assertRefused(await coreRequest.post('/reg/records').set('authorization', adminKey).send(body), 'records', 'records.txt[0]');
    const deleted = await coreRequest.delete('/reg/records/isrt-none').send({ x: LOW });
    assert.strictEqual(deleted.status, 404, deleted.text);
  });

  it('[ISRT6] the urlencoded `_json` tunnel is checked, on a method route and on /reg/access', async function () {
    const json = (o) => JSON.stringify(o); // keeps the lone surrogate as a \u escape: the form value is ASCII
    const viaMethod = await coreRequest.post('/' + username + '/events').set('Authorization', token).type('form')
      .send({ _json: json({ streamIds: ['isrt'], type: 'note/txt', content: HIGH }) });
    assertRefused(viaMethod, 'events.create', 'content');
    const viaReg = await coreRequest.post('/reg/access').type('form')
      .send({ _json: json({ requestingAppId: 'isrt-app', requestedPermissions: [{ streamId: 's', level: 'read', defaultName: LOW }] }) });
    assertRefused(viaReg, '/reg/access', 'requestedPermissions[0].defaultName');
  });

  it('[ISRT8] a JWT jti holding a lone surrogate is answered as already used by the replay store (the line behind the verifiers)', async function () {
    const { markDPoPJtiUsed, markClientAssertionJtiUsed } = require('oauth2/src/storage.ts');
    const exp = Date.now() + 300_000;
    const jkt = 'isrt-jkt-' + cuid().slice(-8);
    for (const jti of ['a' + HIGH, 'b' + LOW]) {
      assert.strictEqual(await markDPoPJtiUsed(platformDB, jkt, jti, exp), false, 'dpop ' + JSON.stringify(jti));
      assert.strictEqual(await markClientAssertionJtiUsed(platformDB, 'isrt-client', jti, exp), false, 'assertion ' + JSON.stringify(jti));
    }
    const plain = 'isrt-' + cuid();
    assert.strictEqual(await markDPoPJtiUsed(platformDB, jkt, plain, exp), true, 'a first use is recorded');
    assert.strictEqual(await markDPoPJtiUsed(platformDB, jkt, plain, exp), false, 'and its replay refused');
    const emoji = 'isrt-' + EMOJI + cuid();
    assert.strictEqual(await markClientAssertionJtiUsed(platformDB, 'isrt-client', emoji, exp), true);
    assert.strictEqual(await markClientAssertionJtiUsed(platformDB, 'isrt-client', emoji, exp), false);
  });

  it('[ISRT7] a JSON body declared utf-16le with a raw lone code unit is checked after decoding', async function () {
    const text = '{"streamIds":["isrt"],"type":"note/txt","content":"a' + '\ud800' + 'b"}';
    // the raw bytes, not a JSON serialization of the Buffer
    const sendUtf16 = (s) => coreRequest.post('/' + username + '/events').set('Authorization', token)
      .set('Content-Type', 'application/json; charset=utf-16le').serialize((b) => b).send(Buffer.from(s, 'utf16le'));
    const res = await sendUtf16(text);
    assertRefused(res, 'utf-16le', 'content');
    const fine = await sendUtf16(text.replace('\ud800', '😀'));
    assert.strictEqual(fine.status, 201, fine.text);
    assert.strictEqual(fine.body.event.content, 'a😀b');
  });

  it('[ISRT4] a refused multipart events.create leaves no upload temp file', async function () {
    const UPLOAD_NAME = /^[0-9a-f]{32}$/;
    const marker = 'isrt-upload-' + crypto.randomBytes(8).toString('hex');
    const since = Date.now() - 2000;
    const withMarker = () => fs.readdirSync(os.tmpdir()).filter((name) => {
      if (!UPLOAD_NAME.test(name)) return false;
      const file = path.join(os.tmpdir(), name);
      try {
        if (fs.statSync(file).mtimeMs < since) return false;
        return fs.readFileSync(file).subarray(0, marker.length).toString() === marker;
      } catch { return false; }
    });
    const res = await coreRequest.post('/' + username + '/events').set('Authorization', token)
      .field('event', JSON.stringify({ streamIds: ['isrt'], type: 'file/attached', description: HIGH }))
      .attach('file', Buffer.concat([Buffer.from(marker), Buffer.alloc(1024, 0x61)]), { filename: 'marked.txt', contentType: 'text/plain' });
    assertRefused(res, 'multipart', 'description');
    const left = await pollUntil(async () => withMarker(), (files) => files.length === 0, { timeoutMs: 3000 });
    assert.deepStrictEqual(left, [], 'the upload temp file is removed once the request is refused');
  });
});
