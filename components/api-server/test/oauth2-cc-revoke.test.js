/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [CCRV] A client_credentials token end to end: introspected active by a
 * resource server, revoked by its client (RFC 7009), then refused at the
 * API and introspected inactive. The real session lookup and deletion run
 * (not a stand-in), so the access the grant mints must be one revocation
 * finds.
 */

/* global initTests, initCore, coreRequest, getNewFixture, cuid */

import assert from 'node:assert/strict';
import * as storage from 'oauth2/src/storage.ts';
import { mintSecret } from 'oauth2/src/clientSecret.ts';
import * as storages from 'storages';
import { injectTestConfigSnapshot } from 'test-helpers';

const CONSENT_URL = 'https://auth.test/oauth2-authorize';
const STATE_KEY = 'test-oauth-state-key-' + 'a1B2c3D4e5'.repeat(2);

describe('[CCRV] client_credentials token: revocation end to end', function () {
  this.timeout(60000);

  let fixtures, restoreConfig, platformDB, username, ccId, ccSecret, rsId, rsSecret;

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    restoreConfig = injectTestConfigSnapshot({ oauth: { consentUrl: CONSENT_URL, stateKey: STATE_KEY } });
    platformDB = storages.platformDB;

    username = 'ccrv' + cuid().slice(-12);
    const appUser = await fixtures.user(username);

    ccSecret = await mintSecret();
    ccId = 'Ccrv.' + cuid().slice(-10);
    await storage.setClient(platformDB, {
      clientId: ccId,
      redirectUris: ['https://app.ccrv.test/cb'],
      scope: ['app:own-data'],
      grantTypes: ['client_credentials'],
      clientName: 'CCRV app',
      clientSecretHash: ccSecret.hash,
      accountUserId: appUser.attrs.id,
      updatedAt: Date.now(),
    });
    rsSecret = await mintSecret();
    rsId = 'CcrvRs.' + cuid().slice(-10);
    await storage.setClient(platformDB, {
      clientId: rsId,
      redirectUris: ['https://rs.ccrv.test/cb'],
      scope: ['app:own-data'],
      grantTypes: ['authorization_code'],
      clientName: 'CCRV resource server',
      clientSecretHash: rsSecret.hash,
      canIntrospect: true,
      updatedAt: Date.now(),
    });
  });

  after(async function () {
    if (restoreConfig != null) restoreConfig();
    for (const id of [ccId, rsId]) {
      try { await storage.deleteClient(platformDB, id); } catch (_) { /* best-effort */ }
    }
    if (fixtures != null) await fixtures.clean();
  });

  function basic (id, secret) {
    return 'Basic ' + Buffer.from(id + ':' + secret).toString('base64');
  }

  function introspect (token) {
    return coreRequest.post('/oauth2/introspect').type('form')
      .set('Authorization', basic(rsId, rsSecret.plaintext)).send({ token });
  }

  async function clientToken () {
    const res = await coreRequest.post('/oauth2/token').type('form')
      .set('Authorization', basic(ccId, ccSecret.plaintext)).send({ grant_type: 'client_credentials' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.access_token;
  }

  function readEvents (token) {
    return coreRequest.get('/' + username + '/events').set('Authorization', token);
  }

  it('[CCRV1] minted, introspected active; revoked by its client: refused at the API, introspected inactive', async function () {
    const token = await clientToken();
    assert.equal((await readEvents(token)).status, 200);
    const before = await introspect(token);
    assert.equal(before.status, 200, before.text);
    assert.equal(before.body.active, true, before.text);
    assert.equal(before.body.client_id, ccId);

    const res = await coreRequest.post('/oauth2/revoke').type('form')
      .set('Authorization', basic(ccId, ccSecret.plaintext)).send({ token });
    assert.equal(res.status, 200, res.text);

    assert.equal((await readEvents(token)).status, 403);
    const after = await introspect(token);
    assert.equal(after.status, 200, after.text);
    assert.equal(after.body.active, false, after.text);
  });

  it('[CCRV2] another client revoking it changes nothing', async function () {
    const token = await clientToken();
    const res = await coreRequest.post('/oauth2/revoke').type('form')
      .set('Authorization', basic(rsId, rsSecret.plaintext)).send({ token });
    assert.equal(res.status, 200, res.text);
    assert.equal((await readEvents(token)).status, 200);
    assert.equal((await introspect(token)).body.active, true);
  });
});
